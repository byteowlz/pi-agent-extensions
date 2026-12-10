import type { ExtensionAPI, ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";

import { nativeHandoffModel } from "./handoff-target.js";

const START_TYPE = "pi-session-tools:handoff-start";
interface StartPlan {
	version: 1;
	requestId: string;
	sessionId: string;
	model: string;
	task: string;
}
export function handoffModel(id: string, ctx: ExtensionContext) {
	const slash = id.indexOf("/");
	if (slash < 1 || slash === id.length - 1) throw Error("Handoff --model requires an exact provider/model ID.");
	const model = ctx.modelRegistry.find(id.slice(0, slash), id.slice(slash + 1));
	if (!model) throw Error(`Unknown handoff model: ${id}. Use an exact provider/model from the model registry.`);
	return model;
}
export function requestedHandoffModel(
	raw: string | undefined,
	mode: "current_tab" | "new_tab",
	ctx: ExtensionContext,
	kind = "pi"
): string | undefined {
	if (kind !== "pi") return nativeHandoffModel(kind, raw);
	const current = mode === "current_tab" && ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const model = raw ?? current;
	if (model) handoffModel(model, ctx);
	return model;
}

/** A fresh native session gets only the command's pinned plan, not parent context. */
export function seedHandoffModel(manager: SessionManager, requestId: string, model: string, task: string): void {
	manager.appendCustomEntry(START_TYPE, {
		version: 1,
		requestId,
		sessionId: manager.getSessionId(),
		model,
		task,
	} satisfies StartPlan);
}
/** Uses the replacement instance's live pi API; old API/context is invalid after newSession. */
export function registerHandoffStart(pi: ExtensionAPI): void {
	let freshSession: string | undefined;
	pi.on("session_start", (event, ctx) => {
		freshSession = event.reason === "new" ? ctx.sessionManager.getSessionId() : undefined;
	});
	pi.on("session_shutdown", () => {
		freshSession = undefined;
	});
	pi.registerCommand("handoff-start", {
		description: "Internal one-use start of a fresh model-selected handoff session.",
		handler: async (args, ctx) => {
			try {
				const entry = ctx.sessionManager.getBranch().at(-1);
				const plan = entry?.type === "custom" && entry.customType === START_TYPE ? (entry.data as StartPlan) : undefined;
				if (
					!plan ||
					freshSession !== ctx.sessionManager.getSessionId() ||
					plan.version !== 1 ||
					args.trim() !== plan.requestId ||
					plan.sessionId !== ctx.sessionManager.getSessionId() ||
					typeof plan.model !== "string" ||
					typeof plan.task !== "string" ||
					Buffer.byteLength(plan.task) > 64 * 1024 ||
					ctx.sessionManager.getBranch().some((e) => e.type === "message")
				)
					throw Error("No matching fresh handoff start; no model or prompt changed.");
				const model = handoffModel(plan.model, ctx);
				freshSession = undefined;
				pi.appendEntry("pi-session-tools:handoff-start-consumed", { requestId: plan.requestId });
				if (!(await pi.setModel(model))) throw Error("Requested handoff model could not be selected; no kickoff was sent.");
				if (ctx.sessionManager.getSessionId() !== plan.sessionId) throw Error("Session changed while selecting handoff model.");
				pi.sendUserMessage(plan.task);
			} catch (error) {
				ctx.ui.notify((error as Error).message, "error");
			}
		},
	});
}
