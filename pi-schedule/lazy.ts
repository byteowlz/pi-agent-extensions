import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseInterval } from "./schedule.js";

const USAGE = "Usage: /lazy for 2h -- <prompt> | /lazy until 18:30 -- <prompt> | /lazy status | /lazy stop";
const MAX_DURATION_MS = 24 * 60 * 60_000;
const MAX_PROMPT_BYTES = 8192;
const MAX_POSTS = 100;
const CUSTOM_TYPE = "pi-schedule:lazy";

interface Plan {
	deadline: number;
	prompt: string;
}
interface ActivePlan extends Plan {
	session: string;
	posted: number;
}

function localDeadline(raw: string, now: number): number {
	const parts = /^(\d{2}):(\d{2})$/.exec(raw);
	if (!parts) throw Error("Use HH:MM for today's local deadline (e.g. 18:30).");
	const hours = Number(parts[1]);
	const minutes = Number(parts[2]);
	if (hours > 23 || minutes > 59) throw Error("Use a valid local time in HH:MM.");
	const date = new Date(now);
	date.setHours(hours, minutes, 0, 0);
	if (date.getHours() !== hours || date.getMinutes() !== minutes) throw Error("That local time does not exist today.");
	return date.getTime();
}

function parsePlan(args: string, now: number): Plan {
	const match = /^(for|until)\s+([^\n]+?)\s+--\s+([\s\S]+)$/.exec(args);
	if (!match) throw Error(USAGE);
	const [, mode, time, prompt] = match;
	if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES || prompt.includes("\0"))
		throw Error("Prompt must be at most 8 KiB and contain no NUL.");
	const parsed = mode === "for" ? parseInterval(time) : { intervalMs: localDeadline(time.trim(), now) - now };
	if ("error" in parsed) throw Error(parsed.error);
	if (parsed.intervalMs <= 0) throw Error("That deadline has already passed today.");
	if (!Number.isFinite(parsed.intervalMs) || parsed.intervalMs > MAX_DURATION_MS)
		throw Error("The deadline must be within 24 hours.");
	return { deadline: now + parsed.intervalMs, prompt };
}

function quantity(amount: number, unit: string): string {
	return `${amount} ${unit}${amount === 1 ? "" : "s"}`;
}
function remaining(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes === 0) return "less than a minute";
	const hours = Math.floor(minutes / 60);
	return [hours ? quantity(hours, "hour") : "", minutes % 60 ? quantity(minutes % 60, "minute") : ""].filter(Boolean).join(" ");
}
function followup(plan: ActivePlan, now: number) {
	plan.posted++;
	return {
		customType: CUSTOM_TYPE,
		content: `You have ${remaining(plan.deadline - now)} left.\n\n${plan.prompt}`,
		display: true,
	};
}
function completedReply(event: AgentBeforeSettleEvent): boolean {
	// Sleep, handoff and other terminating tool batches may have a completed
	// activity outcome, but did not end in a normal completed assistant reply.
	const last = event.context.contextMessages.at(-1);
	return last?.role === "assistant" && last.stopReason === "stop";
}

/** Live human intent only. No timer, scheduler job, or persisted authority. */
export function registerLazy(pi: ExtensionAPI, now = Date.now): void {
	let active: ActivePlan | undefined;
	const clear = () => {
		active = undefined;
	};
	const stop = (ctx: ExtensionContext, reason: string): void => {
		clear();
		ctx.ui.notify(`Lazy stopped: ${reason}.`, "info");
	};
	const current = (ctx: ExtensionContext, at: number): ActivePlan | undefined => {
		if (active?.session !== ctx.sessionManager.getSessionId()) clear();
		if (active && at >= active.deadline) stop(ctx, "deadline reached");
		return active;
	};

	pi.on("session_start", clear);
	pi.on("session_shutdown", clear);
	pi.on("session_tree", clear);
	pi.on("input", (event, ctx) => {
		if (active && event.source !== "extension") stop(ctx, "new user input");
	});
	pi.on("agent_before_settle", (event, ctx) => {
		const at = now();
		const plan = current(ctx, at);
		if (!plan) return;
		if (event.outcome !== "completed") return stop(ctx, "run was interrupted or failed");
		if (event.continue || event.context.pendingMessages.length) return;
		if (!completedReply(event)) return stop(ctx, "run did not finish with a normal reply");
		if (plan.posted >= MAX_POSTS) return stop(ctx, `limit of ${MAX_POSTS} prompts reached`);
		return { entries: [...event.entries, { type: "custom_message", ...followup(plan, at) }], continue: true };
	});

	pi.registerCommand("lazy", {
		description: USAGE,
		handler: async (raw, ctx) => {
			const args = raw.trim();
			const at = now();
			const plan = current(ctx, at);
			if (!args || args === "status") {
				ctx.ui.notify(
					plan
						? `Lazy active: ${remaining(plan.deadline - at)} left; ${plan.posted}/${MAX_POSTS} prompts sent.`
						: "Lazy is inactive.",
					"info"
				);
				return;
			}
			if (args === "stop") {
				if (plan) stop(ctx, "requested");
				else ctx.ui.notify("Lazy is inactive.", "info");
				return;
			}
			let next: ActivePlan | undefined;
			try {
				if (ctx.mode !== "tui" && ctx.mode !== "rpc") throw Error("/lazy requires an interactive TUI or RPC session.");
				next = { ...parsePlan(args, at), session: ctx.sessionManager.getSessionId(), posted: 0 };
				const idle = ctx.isIdle() && !ctx.hasPendingMessages();
				active = next;
				ctx.ui.notify(
					`Lazy active until ${new Date(next.deadline).toLocaleString()} (${idle ? "starting now" : "after the current run"}).`,
					"info"
				);
				if (idle) await pi.sendMessage(followup(next, at), { triggerTurn: true });
			} catch (error) {
				// If parsing failed, keep the already-approved plan. A failed kickoff
				// must not arm a retry, nor clear another command's replacement.
				if (next && active === next) clear();
				ctx.ui.notify(error instanceof Error ? error.message : "Could not start /lazy.", "error");
			}
		},
	});
}
