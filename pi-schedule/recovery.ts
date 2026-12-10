import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadSleepConfig, readWakes, resolveDuration } from "./sleep.js";

interface Handle {
	cancel: () => void;
	isPending?: () => boolean;
}
interface Request {
	sessionId: string;
	token: string;
	due: number;
	guard: () => boolean;
	resume: () => void;
	handle?: Promise<Handle | null>;
}
interface Bridge {
	context: () => ExtensionContext | undefined;
	create: (request: Request, durationMs: number) => Handle;
}
function isRequest(value: unknown): value is Request {
	if (!value || typeof value !== "object") return false;
	const r = value as Partial<Request>;
	return (
		typeof r.sessionId === "string" &&
		typeof r.token === "string" &&
		/^[a-f0-9-]{36}$/.test(r.token) &&
		typeof r.due === "number" &&
		Number.isFinite(r.due) &&
		typeof r.guard === "function" &&
		typeof r.resume === "function"
	);
}
async function accept(request: Request, bridge: Bridge): Promise<Handle | null> {
	const ctx = bridge.context();
	if (!ctx || ctx.sessionManager.getSessionId() !== request.sessionId || !ctx.isIdle() || !request.guard()) return null;
	if (!ctx.hasUI && ctx.mode !== "tui" && ctx.mode !== "rpc") return null;
	const config = loadSleepConfig(ctx.cwd);
	if (config.mode === "off") return null;
	const parsed = resolveDuration(`${(request.due - Date.now()) / 1000}s`, config);
	if ("error" in parsed || readWakes(request.sessionId).length >= config.maxPending) return null;
	if (
		config.mode === "ask" &&
		(!ctx.hasUI ||
			!(await ctx.ui.confirm(
				"Allow sleep?",
				"Error recovery wants to wait until the provider reset/retry time, then retry the unchanged request."
			)))
	)
		return null;
	// Approval is not a stale-state override; revalidate after the asynchronous UI.
	if (
		bridge.context() !== ctx ||
		ctx.sessionManager.getSessionId() !== request.sessionId ||
		!request.guard() ||
		!ctx.isIdle() ||
		JSON.stringify(loadSleepConfig(ctx.cwd)) !== JSON.stringify(config) ||
		readWakes(request.sessionId).length >= config.maxPending
	)
		return null;
	const remaining = resolveDuration(`${(request.due - Date.now()) / 1000}s`, config);
	if ("error" in remaining) return null;
	return bridge.create(request, remaining.durationMs);
}

/** Same store, timers and off/ask/allow policy as the sleep tool; no parallel scheduler. */
export function registerRecoveryWakeBridge(pi: ExtensionAPI, bridge: Bridge): void {
	pi.events.on("pi-schedule:recovery-wake", (data) => {
		if (!isRequest(data) || data.handle) return;
		data.handle = accept(data, bridge).catch(() => null);
	});
}
