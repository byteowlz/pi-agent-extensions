/**
 * pi-tui-rpc: drive one pi session from the TUI and RPC clients simultaneously.
 *
 * Runs inside a TUI-mode pi process, opens a Unix-socket JSONL server, and
 * bridges an external frontend (oqto) onto the SAME live session:
 *
 *   - Outbound: pi extension events are fanned out to every connected client.
 *   - Inbound: prompt/steer/follow_up/abort/get_state/get_messages/lease.
 *   - Input lease: the TUI owns input by default. Remote takeover needs an
 *     explicit TUI confirmation; TUI typing instantly reverts ownership.
 *
 * This is the bridge-era mechanism for dual frontends. pi 2 replaces it with
 * multiple presentation attachments per Session; keep this disposable behind
 * the oqto runner's PiTranslator.
 *
 * Security: the socket is NOT authentication. It shares the trust domain of
 * the pi process (same user); place it in a session-scoped directory.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	PRIVATE_CONTROL_CAPABILITY,
	PRIVATE_CONTROL_EVENT,
	PRIVATE_UI_CAPABILITY,
	PRIVATE_UI_EVENT,
	type PrivateControlCall,
	type PrivateUiCall,
	validPrivatePrompt,
} from "../runtime-interactions/private-ui.js";
import { subagentPolicyPort } from "../runtime-interactions/subagent-policy.js";
import { PrivateControls } from "./private-control.js";
import { PrivateUiBroker, type WaitingPrompt } from "./private-ui.js";

const nonEmpty = <T>(items: T[]): T[] | undefined => (items.length > 0 ? items : undefined);

type SessionActionResult = Promise<{ cancelled: boolean }>;

/**
 * Session replacement actions exist on ExtensionCommandContext only. The ctx
 * we hold may be an event context, so resolve the action by name at runtime
 * and return it bound, or undefined when this ctx cannot perform it.
 */
function sessionAction(
	ctx: ExtensionContext | null,
	name: "newSession" | "fork" | "switchSession"
): ((...args: unknown[]) => SessionActionResult) | undefined {
	if (!ctx) return undefined;
	const fn = (ctx as unknown as Record<string, unknown>)[name];
	if (typeof fn !== "function") return undefined;
	return (...args: unknown[]) => (fn as (...a: unknown[]) => SessionActionResult).apply(ctx, args);
}

/** Narrow a pi model object (or anything model-shaped) to the wire summary. */
function toModelSummary(m: unknown): ModelSummary {
	const r = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
	const str = (v: unknown) => (typeof v === "string" ? v : undefined);
	const num = (v: unknown) => (typeof v === "number" ? v : undefined);
	return {
		id: str(r.id) ?? "",
		provider: str(r.provider) ?? "",
		upstream: modelUpstream(str(r.provider), str(r.id)),
		name: str(r.name),
		api: str(r.api),
		reasoning: typeof r.reasoning === "boolean" ? r.reasoning : undefined,
		contextWindow: num(r.contextWindow),
		maxTokens: num(r.maxTokens),
	};
}
import { type PendingAccessList, collectPendingAccess } from "../runtime-interactions/pending-access.js";
import {
	RUNTIME_INTERACTIONS_CAPABILITY,
	RUNTIME_INTERACTIONS_VERSION,
	responseFrame as interactionResponseFrame,
	negotiatedFrame,
	parseInteractionRequestFrame,
	parseNegotiationFrame,
	statusFrame,
} from "../runtime-interactions/wire.js";
import { type ModelSummary, type RpcDeps, dispatchCommand, dispatchInteractionRequest } from "./dispatch.js";
import { type Hub, createHub } from "./hub.js";
import { InteractionAdapter } from "./interaction-adapter.js";
import { createInteractionContinuity, interactionRuntimeMetadata } from "./interaction-continuity.js";
import { RUNTIME_INTERACTIONS_SOURCE_CAPABILITY, handleSourceFrame } from "./interaction-source.js";
import { createLease, shouldReclaimInput, takeoverDecision } from "./lease.js";
import { modelUpstream } from "./model-upstream.js";
import { type PendingWakeState, pendingWakeState } from "./pending-wake.js";
import { piBuiltinCommands } from "./pi-builtin-commands.js";
import { createPiCommandEngine } from "./pi-command-engine.js";
import { piCommandHost } from "./pi-command-host.js";
import {
	COMMAND_TYPES,
	type ClientCommand,
	type LeaseOwner,
	eventFrame,
	responseFrame,
	validateCommand,
	wireEventData,
} from "./protocol.js";
import { createReloader } from "./reload.js";
import { announceSessionStart, cancelSessionAnnounceWatch } from "./session-announce.js";
import { defaultSocketPath } from "./socket-path.js";

const STATUS_KEY = "pi_tui_rpc";

type UsageTotals = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
type NativeUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total?: number } };
function addUsage(totals: UsageTotals, usage: NativeUsage | undefined): void {
	if (!usage) return;
	totals.input += usage.input ?? 0;
	totals.output += usage.output ?? 0;
	totals.cacheRead += usage.cacheRead ?? 0;
	totals.cacheWrite += usage.cacheWrite ?? 0;
	totals.cost += usage.cost?.total ?? 0;
}
type MessageCounts = {
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
};
function addMessageSummary(
	counts: MessageCounts,
	totals: UsageTotals,
	message: { role?: string; usage?: NativeUsage; content?: unknown } | undefined
): void {
	if (message?.role === "user") counts.userMessages += 1;
	else if (message?.role === "toolResult") {
		counts.toolResults += 1;
		addUsage(totals, message.usage);
	} else if (message?.role === "assistant") {
		counts.assistantMessages += 1;
		counts.toolCalls += toolCallCount(message.content);
		addUsage(totals, message.usage);
	}
}
function textContent(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter((c) => (c as { type?: string }).type === "text")
		.map((c) => (c as { text?: string }).text ?? "")
		.join("");
}
function toolCallCount(content: unknown): number {
	if (!Array.isArray(content)) return 0;
	return content.filter((c) => (c as { type?: string }).type === "toolCall").length;
}

function detectRpcMode(): boolean {
	const argv = process.argv.join(" ");
	return argv.includes("--mode rpc") || argv.includes("--mode=rpc");
}

/**
 * Routing description written by pi-auto-rename as a custom session entry.
 * Duplicated literal (extensions stay standalone); a contract test pins them together.
 */
const DESCRIPTION_ENTRY_TYPE = "pi-auto-rename:description/v1";
const DESCRIPTION_EVENT = "pi-auto-rename:described/v1";

export interface SessionDescriptionSummary {
	description: string;
	topics: string[];
	by: "agent" | "human";
	updatedAt: string;
	revision: number;
}

/** Read the latest description from a session branch (custom entries only). */
export function readSessionDescription(entries: readonly unknown[]): SessionDescriptionSummary | null {
	let latest: SessionDescriptionSummary | null = null;
	let cleared = false;
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		const record = entry as { type?: unknown; customType?: unknown; data?: unknown };
		if (record.type !== "custom" || record.customType !== DESCRIPTION_ENTRY_TYPE) continue;
		const data = record.data as Record<string, unknown> | undefined;
		if (!data || data.version !== 1 || typeof data.description !== "string") continue;
		if (data.by !== "agent" && data.by !== "human") continue;
		if (typeof data.updatedAt !== "string" || typeof data.revision !== "number") continue;
		cleared = data.cleared === true;
		latest = {
			description: data.description,
			topics: Array.isArray(data.topics) ? data.topics.filter((t): t is string => typeof t === "string") : [],
			by: data.by,
			updatedAt: data.updatedAt,
			revision: data.revision,
		};
	}
	return latest && !cleared ? latest : null;
}

interface SessionSnapshot {
	mode: "tui" | "rpc";
	cwd: string;
	sessionFile: string | null;
	sessionId: string | null;
	leafId: string | null;
	sessionName: string | null;
	sessionDescription: SessionDescriptionSummary | null;
	model: ModelSummary | null;
	/** Current source estimate and its paired (possibly routed) limit, not lifetime totals. */
	contextUsage?: { tokens: number | null; contextWindow: number };
	thinkingLevel: string | null;
	isStreaming: boolean;
	isCompacting: boolean;
	/** Pending pi-schedule wake-ups: idle now, resumes by itself. Absent when none or unknown. */
	pendingWake?: PendingWakeState;
	/** What waiting tool calls need, as ordered steps. Absent when nothing waits or unknown. */
	pendingAccess?: PendingAccessList;
	/** Protected prompts open now (kind, title, expiry; never message or value). Absent when none. */
	pendingPrompts?: WaitingPrompt[];
	messageCount: number;
	lease: LeaseOwner;
	/** Source-owned interaction runtime continuity; omitted when unavailable. */
	interactionRuntimeGeneration?: string;
}

/** Slash command behind the RPC `reload`; also usable directly in the TUI. */
const RELOAD_COMMAND = "reload-when-idle";

/** Upper bound for the human takeover prompt (seconds; 0 = unbounded). */
const TAKEOVER_PROMPT_TIMEOUT_S = 120;
const takeoverPromptTimeoutMs = (): number => {
	const raw = Number(process.env.PI_TUI_RPC_TAKEOVER_TIMEOUT_S ?? TAKEOVER_PROMPT_TIMEOUT_S);
	return Number.isFinite(raw) && raw >= 0 ? raw * 1000 : TAKEOVER_PROMPT_TIMEOUT_S * 1000;
};

export default function (pi: ExtensionAPI) {
	const socketPath = process.env.PI_TUI_RPC_SOCKET?.trim() || defaultSocketPath();
	const isRpcMode = detectRpcMode();

	let currentCtx: ExtensionContext | null = null;
	let hub: Hub | null = null;
	let bashAbort: AbortController | null = null;
	let stopTerminalInput: (() => void) | undefined;

	const updateTuiStatus = (): boolean => {
		const ctx = currentCtx;
		if (!ctx || isRpcMode || !ctx.hasUI) {
			return false;
		}
		try {
			ctx.ui.setStatus(STATUS_KEY, lease.owner() === "remote" ? "input: remote RPC client" : undefined);
			return true;
		} catch {
			// The TUI status layer may not be ready yet; lease frames still inform clients.
			return false;
		}
	};

	const lease = createLease({
		confirmTakeover: async () => {
			const ctx = currentCtx;
			const decision = takeoverDecision(process.env, Boolean(ctx && !isRpcMode && ctx.hasUI));
			if (decision !== "ask" || !ctx) return decision === "grant";
			// Remote-triggered, human-answered: bound the wait so an unanswered
			// takeover prompt cannot wedge the TUI dialog indefinitely. Expiry
			// denies — takeover is a privilege, fail-closed (same as tui_denied).
			const waitMs = takeoverPromptTimeoutMs();
			return ctx.ui.confirm("Remote input request", "An RPC client requests input control. Allow?", {
				...(waitMs > 0 ? { timeout: waitMs } : {}),
			});
		},
		onChange: (owner, reason) => {
			privateUi.leaseChanged();
			hub?.broadcast({ type: "lease", owner, reason });
			updateTuiStatus();
		},
	});

	const privateUi = new PrivateUiBroker(
		(client, frame) => hub?.send(client, frame),
		(client) => lease.heldBy(client),
		() => lease.owner() === "remote"
	);
	const privateControls = new PrivateControls(
		(client, frame) => hub?.send(client, frame),
		(client) => privateUi.ownerFor(client),
		async (request) => {
			const context = currentCtx;
			if (!context || request.signal.aborted) return { status: "unavailable" };
			const call: PrivateControlCall<ExtensionContext> = { ...request, context };
			pi.events?.emit?.(PRIVATE_CONTROL_EVENT, call);
			return await (call.response ?? Promise.resolve({ status: "unavailable" }));
		}
	);
	pi.events?.on?.(PRIVATE_UI_EVENT, (value) => {
		if (!hub || !value || typeof value !== "object") return;
		const call = value as PrivateUiCall;
		if (
			call.response ||
			!validPrivatePrompt(call.prompt) ||
			!(call.signal instanceof AbortSignal) ||
			typeof call.local !== "function"
		)
			return;
		call.response = privateUi.request(call);
	});

	pi.on("session_before_switch", () => privateUi.reset());
	pi.on("session_before_fork", () => privateUi.reset());
	pi.on("session_tree", () => privateUi.reset());

	const snapshot = (): SessionSnapshot => {
		const ctx = currentCtx;
		if (!ctx) {
			return {
				mode: isRpcMode ? "rpc" : "tui",
				cwd: process.cwd(),
				sessionFile: null,
				sessionId: null,
				leafId: null,
				sessionName: pi.getSessionName() ?? null,
				sessionDescription: null,
				model: null,
				thinkingLevel: null,
				isStreaming: false,
				isCompacting: false,
				messageCount: 0,
				lease: lease.owner(),
				...interactionRuntimeMetadata(interactionContinuity),
			};
		}
		const usage = ctx.getContextUsage?.();
		return {
			mode: isRpcMode ? "rpc" : "tui",
			cwd: ctx.cwd,
			sessionFile: ctx.sessionManager.getSessionFile() ?? null,
			sessionId: ctx.sessionManager.getSessionId(),
			leafId: ctx.sessionManager.getLeafId() ?? null,
			sessionName: pi.getSessionName() ?? null,
			sessionDescription: readSessionDescription(ctx.sessionManager.getBranch()),
			// pi RPC shape: the full model object.
			model: ctx.model ? toModelSummary(ctx.model) : null,
			contextUsage: usage ? { tokens: usage.tokens, contextWindow: usage.contextWindow } : undefined,
			thinkingLevel: pi.getThinkingLevel(),
			isStreaming: !ctx.isIdle(),
			isCompacting: compacting,
			messageCount: ctx.sessionManager.getBranch().length,
			lease: lease.owner(),
			// Idle but not finished: a pending pi-schedule wake-up resumes this Session.
			pendingWake: pendingWakeState(ctx.sessionManager.getSessionId()),
			// Tool calls waiting for access the human has not given yet, from every extension.
			pendingAccess: collectPendingAccess(pi.events),
			// Any extension's protected prompt (sudo, SSH, kyz, approvals), so a client can
			// say "needs you" for this Session without being attached to it.
			pendingPrompts: nonEmpty(privateUi.waiting()),
			...interactionRuntimeMetadata(interactionContinuity),
		};
	};

	// pi core refuses prompts while compacting (session.prompt() throws
	// "Cannot submit a prompt while compaction is in progress"), so remote
	// prompts in that window are parked and flushed when compaction ends.
	// session_compact and session_compact_failed both fire even for aborted
	// compactions, so the flush always has a trigger.
	let compacting = false;
	const parkedPrompts: Array<{ kind: "immediate" | "steer" | "followUp"; message: string }> = [];
	const PARK_LIMIT = 50;

	const deliverParked = (): void => {
		const queue = parkedPrompts.splice(0);
		for (const item of queue) {
			try {
				if (item.kind === "immediate") {
					pi.sendUserMessage(item.message);
				} else {
					pi.sendUserMessage(item.message, { deliverAs: item.kind });
				}
			} catch {
				// A parked prompt that still fails (session replaced mid-flush,
				// input handler refusal) is dropped rather than retried forever;
				// the client pickup path (get_entries) stays authoritative.
			}
		}
	};

	// One reloader per extension runtime; a reload replaces this runtime.
	const reloader = createReloader({
		isCompacting: () => compacting,
		onState: (state, detail) => {
			hub?.broadcast(eventFrame("reload", { state, ...(detail ? { detail } : {}) }));
			const ctx = currentCtx;
			if (!ctx || isRpcMode || !ctx.hasUI) return;
			try {
				if (state === "queued") ctx.ui.notify("Reload queued: it runs when the current turn finishes.", "info");
				if (state === "failed") ctx.ui.notify(`Reload failed: ${detail ?? "unknown error"}`, "error");
			} catch {
				// UI not ready; the event frame still informs clients.
			}
		},
	});

	// Command handlers get the command context that owns waitForIdle()/reload().
	pi.registerCommand(RELOAD_COMMAND, {
		description: "Reload extensions, skills and settings now, or when the current turn finishes",
		handler: async (_args, ctx) => {
			reloader.request(ctx);
		},
	});

	const settleCompaction = (): void => {
		if (!compacting) return;
		compacting = false;
		deliverParked();
	};

	const deps = (clientId: string): RpcDeps => {
		const ctx = currentCtx;
		return {
			isStreaming: () => (ctx ? !ctx.isIdle() : false),
			isCompacting: () => compacting,
			parkPrompt: (kind, message) => {
				if (parkedPrompts.length >= PARK_LIMIT) return false;
				parkedPrompts.push({ kind, message });
				return true;
			},
			sendUserMessage: (message, options) => {
				if (options?.deliverAs) {
					return pi.sendUserMessage(message, { deliverAs: options.deliverAs });
				}
				return pi.sendUserMessage(message);
			},
			abort: () => {
				ctx?.abort();
			},
			requestReload: () => {
				if (!ctx) return "unavailable";
				const state = reloader.preview(!ctx.isIdle());
				if (state !== "already_pending") {
					// Runs the command above, even mid-run, with a command context.
					pi.sendUserMessage(`/${RELOAD_COMMAND}`, { expandPromptTemplates: true });
				}
				return state;
			},
			getState: () => ({ ...snapshot() }),
			getMessages: () => (ctx ? ctx.sessionManager.getBranch() : []),
			getAvailableModels: () => {
				if (!ctx) return { models: [] };
				// Return both lists: the session-scoped models (what this session is
				// allowed to use) and the full registry. Scoped is always a subset.
				const scopedModels = (ctx as unknown as { scopedModels?: Array<{ model: unknown }> }).scopedModels ?? [];
				const scoped = scopedModels.map((s) => toModelSummary(s.model));
				const models = ctx.modelRegistry.getAvailable().map(toModelSummary);
				return { scoped, models };
			},
			setModel: async (provider, modelId) => {
				if (!ctx) return false;
				const model = ctx.modelRegistry.find(provider, modelId);
				if (!model) return false;
				return pi.setModel(model);
			},
			setThinkingLevel: (level) => {
				pi.setThinkingLevel(level as Parameters<typeof pi.setThinkingLevel>[0]);
			},
			currentModel: () => {
				const m = ctx?.model;
				return m ? { id: m.id, name: m.name, provider: m.provider, reasoning: m.reasoning } : undefined;
			},
			getThinkingLevel: () => pi.getThinkingLevel(),
			getAvailableThinkingLevels: () => {
				const model = ctx?.model;
				if (!model) return ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
				if (!model.reasoning) return ["off"];
				// Mirrors @earendil-works/pi-ai's getSupportedThinkingLevels.
				const base = ["off", "minimal", "low", "medium", "high"];
				const map = model.thinkingLevelMap as Record<string, string | null | undefined> | undefined;
				const extended = ["xhigh", "max"].filter((l) => map?.[l] !== undefined);
				const dropped = new Set(
					Object.entries(map ?? {})
						.filter(([, v]) => v === null)
						.map(([k]) => k)
				);
				return [...base.filter((l) => !dropped.has(l)), ...extended];
			},
			getEntries: (since) => {
				const sm = ctx?.sessionManager;
				if (!sm) return { entries: [], leafId: null };
				let entries = sm.getEntries();
				if (since !== undefined) {
					const index = entries.findIndex((e) => e.id === since);
					if (index === -1) throw new Error(`Entry not found: ${since}`);
					entries = entries.slice(index + 1);
				}
				return { entries, leafId: sm.getLeafId() };
			},
			getTree: () => {
				const sm = ctx?.sessionManager;
				return sm ? { tree: sm.getTree(), leafId: sm.getLeafId() } : { tree: [], leafId: null };
			},
			getForkMessages: () => {
				const sm = ctx?.sessionManager;
				if (!sm) return { messages: [] };
				const text = (content: unknown): string => {
					if (typeof content === "string") return content;
					if (Array.isArray(content)) {
						return content
							.filter((c) => (c as { type?: string }).type === "text")
							.map((c) => (c as { text?: string }).text ?? "")
							.join("");
					}
					return "";
				};
				const messages: Array<{ entryId: string; text: string }> = [];
				for (const entry of sm.getEntries()) {
					if (entry.type !== "message") continue;
					const message = (entry as { message?: { role?: string; content?: unknown } }).message;
					if (message?.role !== "user") continue;
					const value = text(message.content).trim();
					if (value) messages.push({ entryId: entry.id, text: value });
				}
				return { messages };
			},
			getLastAssistantText: () => {
				const sm = ctx?.sessionManager;
				if (!sm) return undefined;
				const entries = sm.getBranch();
				for (let i = entries.length - 1; i >= 0; i--) {
					const entry = entries[i] as { type?: string; message?: { role?: string; stopReason?: string; content?: unknown } };
					if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
					if (entry.message.stopReason === "aborted" && !Array.isArray(entry.message.content)) continue;
					if (entry.message.stopReason === "aborted" && (entry.message.content as unknown[]).length === 0) continue;
					const text = textContent(entry.message.content);
					const trimmed = text.trim();
					return trimmed || undefined;
				}
				return undefined;
			},
			getSessionStats: () => {
				const sm = ctx?.sessionManager;
				const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
				const add = (usage: NativeUsage | undefined) => addUsage(totals, usage);
				const counts = { userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0 };
				for (const entry of sm?.getEntries() ?? []) {
					const e = entry as {
						type?: string;
						usage?: never;
						message?: { role?: string; usage?: never; content?: Array<{ type?: string }> };
					};
					if ((e.type === "branch_summary" || e.type === "compaction") && e.usage) {
						add(e.usage);
					}
					if (e.type !== "message") continue;
					counts.totalMessages += 1;
					addMessageSummary(counts, totals, e.message);
				}
				const usage = ctx?.getContextUsage();
				return {
					...counts,
					tokens: {
						input: totals.input,
						output: totals.output,
						cacheRead: totals.cacheRead,
						cacheWrite: totals.cacheWrite,
					},
					cost: totals.cost,
					contextUsage: usage ? { tokens: usage.tokens, contextWindow: usage.contextWindow } : undefined,
				};
			},
			getCommands: () => ({ commands: pi.getCommands() }),
			// newSession/fork/switchSession live on ExtensionCommandContext; the
			// captured ctx may come from an event, so probe at runtime.
			newSession: async (parentSession) => {
				const fn = sessionAction(ctx, "newSession");
				if (!fn) return { cancelled: true };
				const result = await fn(parentSession ? { parentSession } : undefined);
				return { cancelled: result.cancelled };
			},
			switchSession: async (sessionPath) => {
				const fn = sessionAction(ctx, "switchSession");
				if (!fn) return { cancelled: true };
				const result = await fn(sessionPath);
				return { cancelled: result.cancelled };
			},
			fork: async (entryId) => {
				const fn = sessionAction(ctx, "fork");
				if (!fn) return { cancelled: true };
				const result = await fn(entryId);
				return { cancelled: result.cancelled };
			},
			setSessionName: (name) => {
				pi.setSessionName(name);
			},
			exportHtml: async (outputPath) => {
				if (!ctx) return undefined;
				try {
					const pkg = (await import("@earendil-works/pi-coding-agent")) as unknown as {
						exportSessionToHtml?: (sm: unknown, state: unknown, options?: { outputPath?: string }) => Promise<string | undefined>;
					};
					if (!pkg.exportSessionToHtml) return undefined;
					const path = await pkg.exportSessionToHtml(ctx.sessionManager, {}, outputPath ? { outputPath } : undefined);
					return typeof path === "string" ? path : undefined;
				} catch {
					return undefined;
				}
			},
			compact: (customInstructions) => {
				ctx?.compact(customInstructions ? { customInstructions } : undefined);
			},
			bash: async (command) => {
				if (!ctx) return { stdout: "", stderr: "no session", exitCode: null, cancelled: false };
				bashAbort = new AbortController();
				try {
					const result = await pi.exec("bash", ["-lc", command], {
						cwd: ctx.cwd,
						signal: bashAbort.signal,
					});
					const r = result as { stdout?: string; stderr?: string; exitCode?: number | null };
					return {
						stdout: r.stdout ?? "",
						stderr: r.stderr ?? "",
						exitCode: r.exitCode ?? null,
						cancelled: false,
					};
				} catch (error) {
					return {
						stdout: "",
						stderr: String(error),
						exitCode: null,
						cancelled: bashAbort.signal.aborted,
					};
				}
			},
			abortBash: () => {
				const controller = bashAbort;
				if (!controller) return false;
				controller.abort();
				return true;
			},
			leaseRequest: () => lease.requestRemote(clientId),
			leaseRelease: () => lease.release(clientId),
			leaseOwner: () => lease.owner(),
			leaseHeld: () => lease.heldBy(clientId),
		};
	};

	const handleCommand = (clientId: string, command: ClientCommand, reply: (frame: unknown) => void): void => {
		void dispatchCommand(command, deps(clientId))
			.then((result) => {
				reply(responseFrame(command.type, command.id, result));
			})
			.catch((error: unknown) => {
				reply(responseFrame(command.type, command.id, { success: false, error: String(error) }));
			});
	};

	// Source-owned continuity for the interaction attachment lifetime. It is not a
	// PID, timestamp, grant, session id or adapter-invented generation. Missing
	// means the projection is unavailable; changed/added/lost must poison the host
	// attachment and force fresh admission.
	const interactionContinuity = createInteractionContinuity();

	// Explicit port construction. Commands are served by the catalog-fenced engine
	// over Pi's public extension API; every family without a real engine port still
	// reports a concrete unavailability. Nothing else is advertised as delivered.
	const interactionAdapter = new InteractionAdapter({
		ports: {
			commands: createPiCommandEngine(
				piCommandHost(
					pi,
					() => interactionContinuity.current(),
					// Built-ins as typed operations on the live context, never as slash text.
					() => {
						const live = deps("command-engine");
						const context = currentCtx;
						return piBuiltinCommands({
							setSessionName: (name) => live.setSessionName(name),
							thinkingLevels: () => live.getAvailableThinkingLevels(),
							setThinkingLevel: (level) => live.setThinkingLevel(level),
							modelTargets: () => {
								const ctx = currentCtx;
								if (!ctx) return [];
								const scoped = ((ctx as unknown as { scopedModels?: Array<{ model: unknown }> }).scopedModels ?? [])
									.map((entry) => toModelSummary(entry.model))
									.map((model) => `${model.provider}/${model.id}`);
								const all = ctx.modelRegistry
									.getAvailable()
									.map(toModelSummary)
									.map((model) => `${model.provider}/${model.id}`);
								return (scoped.length ? scoped : all).slice(0, 64);
							},
							setModel: (provider, modelId) => live.setModel(provider, modelId),
							compact: (instructions) => {
								if (!context) return false;
								live.compact(instructions);
								return true;
							},
							reload: () => live.requestReload?.() ?? "unavailable",
							...(sessionAction(context, "newSession")
								? { newSession: async () => ({ cancelled: (await live.newSession(undefined)).cancelled }) }
								: {}),
						});
					}
				)
			),
			// Subagent settings (owner 2026-12-07): pi-session-tools owns them and answers
			// over the bus; unavailable while it is not loaded.
			...(pi.events ? { policy: subagentPolicyPort(pi.events) } : {}),
		},
	});

	const startHub = async (): Promise<void> => {
		if (hub) {
			return;
		}
		hub = createHub({
			socketPath,
			interactionVersions: [1],
			onConnect: (_clientId, reply) => {
				reply({
					type: "hello",
					v: 1,
					pid: process.pid,
					lease: lease.owner(),
					commands: COMMAND_TYPES,
					capabilities: [
						PRIVATE_UI_CAPABILITY,
						PRIVATE_CONTROL_CAPABILITY,
						"connection_leases_v1",
						"reload_when_idle_v1",
						RUNTIME_INTERACTIONS_CAPABILITY,
						// Source-frame support is advertised separately from engine availability.
						RUNTIME_INTERACTIONS_SOURCE_CAPABILITY,
					],
				});
			},
			onDisconnect: (clientId) => {
				privateUi.disconnect(clientId);
				lease.disconnect(clientId);
			},
			onLine: (clientId, value, reply) => {
				if (privateControls.handle(clientId, value, reply)) return;
				if (privateUi.handle(clientId, value, reply)) return;
				const negotiation = parseNegotiationFrame(value);
				if (negotiation.ok) {
					const version = negotiation.value;
					if (version === null) hub?.clearInteraction(clientId);
					else hub?.negotiateInteraction(clientId, version);
					reply(negotiatedFrame(version));
					return;
				}
				if (typeof value === "object" && value !== null && (value as { type?: unknown }).type === "interaction_source") {
					void handleSourceFrame(value, {
						adapter: interactionAdapter,
						// Actual bridge context only: native session + owning continuity.
						currentSource: () => {
							const native = currentCtx?.sessionManager.getSessionId();
							const epoch = interactionContinuity.current();
							if (!native || !epoch) return undefined;
							return { nativeSessionId: native, runtimeGeneration: epoch };
						},
						negotiated: () => hub?.interactionVersion(clientId) === RUNTIME_INTERACTIONS_VERSION,
						// Effects need this connection's own live input lease, never a claim.
						controls: () => lease.heldBy(clientId),
					}).then((frame) => {
						// Direct replies are gated too: a source result never bypasses negotiation.
						if (
							frame.type === "interaction_source_response" &&
							hub?.interactionVersion(clientId) !== RUNTIME_INTERACTIONS_VERSION
						) {
							reply({ type: "interaction_source_status", requestId: frame.response.requestId, code: "not_negotiated" });
							return;
						}
						reply(frame);
					});
					return;
				}
				if (typeof value === "object" && value !== null && (value as { type?: unknown }).type === "interaction") {
					const requestedId = (value as { request?: { requestId?: unknown } }).request?.requestId;
					const correlation = typeof requestedId === "string" ? requestedId.slice(0, 128) : undefined;
					// Interaction requests are only served on a connection that negotiated v1.
					if (hub?.interactionVersion(clientId) !== RUNTIME_INTERACTIONS_VERSION) {
						reply(statusFrame("not_negotiated", correlation));
						return;
					}
					const parsed = parseInteractionRequestFrame(value);
					if (!parsed.ok) {
						reply(statusFrame("invalid_request", correlation));
						return;
					}
					// No authenticated personal binding source exists in this bridge. The
					// dispatch reports that gap; it never synthesizes a RuntimeBinding.
					void dispatchInteractionRequest(parsed.value, {
						adapter: interactionAdapter,
						leaseHeld: () => lease.heldBy(clientId),
					}).then((outcome) => {
						if (outcome.ok) reply(interactionResponseFrame(outcome.response));
						else reply(statusFrame(outcome.code, parsed.value.requestId));
					});
					return;
				}
				const checked = validateCommand(value);
				if (!checked.ok) {
					reply(responseFrame("unknown", undefined, { success: false, error: checked.error }));
					return;
				}
				handleCommand(clientId, checked.command, reply);
			},
		});
		await hub.start();
		// A listening hub is a new interaction attachment lifetime.
		interactionContinuity.reissue("session_start");
	};

	const stopHub = async (): Promise<void> => {
		// Clear before closing so no observer sees a stale epoch for a dead attachment.
		interactionContinuity.clear("session_shutdown");
		privateUi.reset();
		privateControls.reset();
		if (!hub) {
			return;
		}
		const current = hub;
		hub = null;
		await current.stop();
	};

	pi.on("session_start", async (event, ctx) => {
		currentCtx = ctx;
		stopTerminalInput?.();
		stopTerminalInput = undefined;
		if (!isRpcMode && ctx.hasUI)
			stopTerminalInput = ctx.ui.onTerminalInput?.((data) => {
				if (lease.owner() === "remote" && shouldReclaimInput(data)) lease.onTuiInput();
				return undefined;
			});
		privateUi.reset();
		lease.reset("session_reset");
		await startHub();
		// Hint the personal Runner that this session exists (new/switch/fork/resume).
		// Detached and silent: never delays Pi and the 5-minute sweep is the fallback.
		announceSessionStart(event, ctx, socketPath);
		hub?.broadcast(eventFrame("session_start", wireEventData("session_start", event)));
		updateTuiStatus();
	});

	// pi-auto-rename emits this after it appends a description entry; surface it
	// live so routing clients do not have to poll the session file.
	pi.events?.on?.(DESCRIPTION_EVENT, (payload) => {
		hub?.broadcast(eventFrame("session_described", payload));
	});

	pi.on("session_shutdown", async (event) => {
		stopTerminalInput?.();
		stopTerminalInput = undefined;
		reloader.shutdown((event as { reason?: string }).reason ?? "quit");
		hub?.broadcast(eventFrame("session_shutdown", wireEventData("session_shutdown", event)));
		cancelSessionAnnounceWatch();
		currentCtx = null;
		lease.reset("session_shutdown");
		await stopHub();
	});

	pi.on("input", async (event, ctx) => {
		currentCtx = ctx;
		if (event.source === "interactive") {
			lease.onTuiInput();
		}
		hub?.broadcast(eventFrame("input", { text: event.text, source: event.source }));
		return undefined;
	});

	type ForwardableEvent =
		| "agent_start"
		| "agent_end"
		| "agent_settled"
		| "turn_start"
		| "turn_end"
		| "message_start"
		| "message_update"
		| "message_end"
		| "tool_execution_start"
		| "tool_execution_update"
		| "tool_execution_end"
		| "model_select"
		| "thinking_level_select"
		| "session_before_compact"
		| "session_compact"
		| "session_compact_failed";

	// pi.on is overloaded per event name; "agent_start" is the narrowest result
	// type of the forwarded set and every handler only returns undefined.
	const forward = (name: ForwardableEvent): void => {
		pi.on(name as "agent_start", async (event, ctx) => {
			currentCtx = ctx;
			if (name === "session_before_compact") compacting = true;
			if (name === "session_compact" || name === "session_compact_failed") settleCompaction();
			hub?.broadcast(eventFrame(name, wireEventData(name, event)));
			return undefined;
		});
	};

	forward("agent_start");
	forward("agent_end");
	// Not in the pinned 0.74 extension API; registered via the same cast so it
	// works at runtime on pi builds that emit it (0.85+).
	forward("agent_settled");
	forward("turn_start");
	forward("turn_end");
	forward("message_start");
	forward("message_update");
	forward("message_end");
	forward("tool_execution_start");
	forward("tool_execution_update");
	forward("tool_execution_end");
	forward("model_select");
	forward("thinking_level_select");
	forward("session_before_compact");
	forward("session_compact");
	forward("session_compact_failed");
}
