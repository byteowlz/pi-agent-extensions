/** Bounded provider-error recovery. Classification advises; deterministic rules authorize each fix. */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AdvisorConfig, advise } from "./advisor.js";
import { type RecoveryPlan, planRecovery } from "./policy.js";
import { type RecoveryWakeHandle, requestRecoveryWake } from "./wake.js";

export interface RecoveryConfig {
	enabled: boolean;
	maxRetries: number;
	retryMessage: string;
	debug: boolean;
	timedRecovery: boolean;
	maxWaitMs: number;
	handlers: { thinkingLevel: boolean; imageInput: boolean; genericParameter: boolean };
	advisor: AdvisorConfig;
}
export const DEFAULT_CONFIG: RecoveryConfig = {
	enabled: true,
	maxRetries: 3,
	retryMessage: "continue",
	debug: false,
	timedRecovery: true,
	maxWaitMs: 86_400_000,
	handlers: { thinkingLevel: true, imageInput: true, genericParameter: true },
	advisor: { enabled: false, provider: "eavs-d3", model: "vllm-sr/d3-lite", minProbability: 0.9, timeoutMs: 1500 },
};
const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const bool = (value: unknown, fallback: boolean): boolean => (typeof value === "boolean" ? value : fallback);
const bounded = (value: unknown, fallback: number, min: number, max: number): number =>
	typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
export function loadConfig(cwd: string): RecoveryConfig {
	for (const path of [
		join(cwd, "pi-error-recovery.json"),
		join(cwd, ".pi", "pi-error-recovery.json"),
		join(homedir(), ".pi", "agent", "pi-error-recovery.json"),
	]) {
		if (!existsSync(path)) continue;
		try {
			const raw = record(JSON.parse(readFileSync(path, "utf8")));
			const handlers = record(raw.handlers);
			const advisor = record(raw.advisor);
			return {
				enabled: bool(raw.enabled, true),
				debug: bool(raw.debug, false),
				maxRetries: Math.floor(bounded(raw.maxRetries, 3, 0, 10)),
				retryMessage:
					typeof raw.retryMessage === "string" && raw.retryMessage.trim() ? raw.retryMessage.slice(0, 500) : "continue",
				timedRecovery: bool(raw.timedRecovery, true),
				maxWaitMs: bounded(raw.maxWaitMs, 86_400_000, 10_000, 86_400_000),
				handlers: {
					thinkingLevel: bool(handlers.thinkingLevel, true),
					imageInput: bool(handlers.imageInput, true),
					genericParameter: bool(handlers.genericParameter, true),
				},
				advisor: {
					enabled: bool(advisor.enabled, false),
					provider: typeof advisor.provider === "string" ? advisor.provider : "eavs-d3",
					model: typeof advisor.model === "string" ? advisor.model : "vllm-sr/d3-lite",
					minProbability: bounded(advisor.minProbability, 0.9, 0.9, 1),
					timeoutMs: bounded(advisor.timeoutMs, 1500, 100, 10_000),
				},
			};
		} catch {
			return { ...DEFAULT_CONFIG, enabled: false };
		} // malformed config fails closed
	}
	return DEFAULT_CONFIG;
}
interface AssistantError {
	role: "assistant";
	stopReason?: string;
	errorMessage?: string;
	provider?: string;
	model?: string;
}
interface Observation {
	error: string;
	epoch: number;
	session: string;
	model: string;
	modelSnapshot: string;
}
interface Filter {
	error: string;
	image: boolean;
	signature: string;
}
const STATE = "pi-error-recovery-state";
export interface RecoveryDependencies {
	config?: (cwd: string) => RecoveryConfig;
	now?: () => number;
	wake?: typeof requestRecoveryWake;
	advisor?: typeof advise;
}

export function registerRecovery(pi: ExtensionAPI, dependencies: RecoveryDependencies = {}): void {
	const configFor = dependencies.config ?? loadConfig;
	const now = dependencies.now ?? Date.now;
	let epoch = 0;
	let used = 0;
	let imageUsed = false;
	let applying = false;
	let expectedStart = false;
	let busy = false;
	let observation: Observation | undefined;
	let filter: Filter | undefined;
	let wake: RecoveryWakeHandle | null = null;
	const notice = (ctx: ExtensionContext, text: string): void => {
		if (ctx.hasUI) ctx.ui.notify(`[error-recovery] ${text}`, "warning");
	};
	const cancel = (): void => {
		epoch++;
		observation = undefined;
		filter = undefined;
		expectedStart = false;
		wake?.cancel();
		wake = null;
	};
	const save = (ctx: ExtensionContext): void =>
		pi.appendEntry(STATE, { v: 1, session: ctx.sessionManager.getSessionId(), used, imageUsed });
	const resetBudget = (ctx: ExtensionContext): void => {
		cancel();
		used = 0;
		imageUsed = false;
		save(ctx);
	};
	const modelKey = (ctx: ExtensionContext): string => (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "");
	const modelSnapshot = (ctx: ExtensionContext): string => JSON.stringify(ctx.model ?? null);
	const stamp = (ctx: ExtensionContext): string =>
		JSON.stringify([
			epoch,
			ctx.sessionManager.getSessionId(),
			ctx.sessionManager.getLeafId(),
			modelSnapshot(ctx),
			pi.getThinkingLevel(),
			configFor(ctx.cwd),
		]);
	const filterStamp = (ctx: ExtensionContext): string =>
		JSON.stringify([epoch, ctx.sessionManager.getSessionId(), modelSnapshot(ctx), pi.getThinkingLevel(), configFor(ctx.cwd)]);
	const retry = (ctx: ExtensionContext, error: string, image: boolean, config: RecoveryConfig): void => {
		filter = { error, image, signature: filterStamp(ctx) };
		expectedStart = true;
		try {
			pi.sendMessage(
				{ customType: "pi-error-recovery-retry", content: config.retryMessage, display: true, details: { attempt: used } },
				{ triggerTurn: true }
			);
		} catch {
			cancel();
			notice(ctx, "Retry dispatch failed; not retried again automatically.");
		}
	};
	pi.on("session_start", async (_event, ctx) => {
		cancel();
		used = 0;
		imageUsed = false;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== STATE) continue;
			const data = record(entry.data);
			if (
				data.v === 1 &&
				data.session === ctx.sessionManager.getSessionId() &&
				Number.isInteger(data.used) &&
				typeof data.used === "number" &&
				data.used >= 0 &&
				data.used <= 10
			) {
				used = data.used;
				imageUsed = data.imageUsed === true;
			}
		}
	});
	pi.on("session_shutdown", async () => {
		cancel();
	});
	pi.on("session_tree", async () => {
		cancel();
	});
	pi.on("model_select", async () => {
		cancel();
	});
	pi.on("thinking_level_select", async () => {
		if (!applying) cancel();
	});
	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") {
			cancel();
			return;
		}
		resetBudget(ctx); // actual new user intent, not matching text or a time heuristic
	});
	pi.on("agent_start", async () => {
		if (expectedStart) expectedStart = false;
		else cancel();
	});
	pi.on("agent_end", async (event, ctx) => {
		observation = undefined;
		const last = [...event.messages].reverse().find((message) => message.role === "assistant") as AssistantError | undefined;
		if (last?.stopReason !== "error" || !last.errorMessage) {
			cancel();
			if (last && last.stopReason !== "aborted" && used) {
				used = 0;
				imageUsed = false;
				save(ctx);
			}
			return;
		}
		if (last.provider && last.model && `${last.provider}/${last.model}` !== modelKey(ctx)) return;
		observation = {
			error: last.errorMessage,
			epoch,
			session: ctx.sessionManager.getSessionId(),
			model: modelKey(ctx),
			modelSnapshot: modelSnapshot(ctx),
		};
	});
	// One context hook: image filtering and exact triggering-error removal cannot consume each other.
	pi.on("context", async (event, ctx) => {
		if (!filter) return;
		const pending = filter;
		filter = undefined;
		if (pending.signature !== filterStamp(ctx)) return;
		let trigger = -1;
		for (let index = event.messages.length - 1; index >= 0; index--) {
			const assistant = event.messages[index] as AssistantError;
			if (assistant.role === "assistant" && assistant.stopReason === "error" && assistant.errorMessage === pending.error) {
				trigger = index;
				break;
			}
		}
		const messages = event.messages
			.filter((_message, index) => index !== trigger)
			.map((message) => {
				if (!pending.image || message.role !== "user" || typeof message.content === "string") return message;
				return { ...message, content: message.content.filter((block) => block.type !== "image") } as AgentMessage;
			});
		return { messages };
	});
	const executePlan = async (
		plan: Exclude<RecoveryPlan, { kind: "stop" }>,
		observed: Observation,
		ctx: ExtensionContext,
		config: RecoveryConfig
	): Promise<void> => {
		if (used >= config.maxRetries || (plan.kind === "image" && imageUsed)) {
			notice(ctx, `Recovery budget exhausted (${used}/${config.maxRetries}); waiting for new user input.`);
			return;
		}
		used++;
		imageUsed ||= plan.kind === "image";
		try {
			save(ctx);
		} catch {
			notice(ctx, "Cannot persist retry budget; stopped.");
			return;
		}
		if (plan.kind === "thinking") {
			applying = true;
			try {
				pi.setThinkingLevel(plan.level);
			} finally {
				applying = false;
			}
			if (pi.getThinkingLevel() !== plan.level || epoch !== observed.epoch) return;
		}
		const pinned = stamp(ctx);
		const guard = (): boolean => pinned === stamp(ctx) && ctx.isIdle();
		if (plan.kind === "wait") {
			let fired = false;
			const handle = await (dependencies.wake ?? requestRecoveryWake)(pi, {
				sessionId: observed.session,
				due: plan.due,
				guard,
				resume: () => {
					if (fired) return;
					fired = true;
					if (guard()) {
						wake = null;
						retry(ctx, observed.error, false, config);
					}
				},
			});
			if (!guard()) {
				handle?.cancel();
				return;
			}
			wake = handle;
			notice(
				ctx,
				handle
					? `Waiting until ${new Date(plan.due).toISOString()} (${used}/${config.maxRetries}); /sleep can cancel it.`
					: "Sleep unavailable, refused, or requires approval; no immediate retry."
			);
		} else if (guard()) {
			notice(ctx, `Applying ${plan.kind} recovery (${used}/${config.maxRetries}).`);
			retry(ctx, observed.error, plan.kind === "image", config);
		}
	};
	// Never compete with native retry/compaction/queued continuation at agent_end.
	pi.on("agent_settled", async (_event, ctx) => {
		const observed = observation;
		observation = undefined;
		const config = configFor(ctx.cwd);
		if (
			busy ||
			!observed ||
			!config.enabled ||
			!ctx.isIdle() ||
			observed.epoch !== epoch ||
			observed.session !== ctx.sessionManager.getSessionId() ||
			observed.model !== modelKey(ctx) ||
			observed.modelSnapshot !== modelSnapshot(ctx)
		)
			return;
		busy = true;
		try {
			const plan = planRecovery(
				observed.error,
				pi.getThinkingLevel(),
				{ ...config.handlers, timedRecovery: config.timedRecovery, maxWaitMs: config.maxWaitMs },
				now(),
				used
			);
			if (plan.kind === "stop") {
				const before = stamp(ctx);
				const category = await (dependencies.advisor ?? advise)(observed.error, ctx, config.advisor);
				if (before === stamp(ctx)) notice(ctx, `${plan.reason}${category ? `; advisor: ${category} (advice only)` : ""}.`);
				return;
			}
			await executePlan(plan, observed, ctx, config);
		} catch {
			notice(ctx, "Recovery failed safely; no automatic fallback.");
		} finally {
			busy = false;
		}
	});
	pi.registerCommand("error-recovery", {
		description: "Error recovery: status, reset, or debug",
		handler: async (args, ctx) => {
			if (args.trim() === "reset") {
				resetBudget(ctx);
				notice(ctx, "Recovery state cleared.");
				return;
			}
			if (!args.trim() || ["status", "debug"].includes(args.trim())) {
				const config = configFor(ctx.cwd);
				notice(
					ctx,
					`enabled=${config.enabled} retries=${used}/${config.maxRetries} waiting=${Boolean(wake && (wake.isPending?.() ?? true))} advisor=${config.advisor.enabled} (advice only)`
				);
				return;
			}
			notice(ctx, "Usage: /error-recovery [status|reset|debug]");
		},
	});
}
export default function (pi: ExtensionAPI): void {
	registerRecovery(pi);
}
