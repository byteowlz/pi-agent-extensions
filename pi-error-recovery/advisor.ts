import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ERROR_CLASSES, type ErrorClass, classifierRequest } from "./corpus.js";

export interface AdvisorConfig {
	enabled: boolean;
	provider: string;
	model: string;
	minProbability: number;
	timeoutMs: number;
}
/** Optional, one-call advice only. No persistence of teacher outputs and no action authority. */
export async function advise(
	error: string,
	ctx: ExtensionContext,
	config: AdvisorConfig,
	transport: typeof fetch = fetch
): Promise<ErrorClass | undefined> {
	if (!config.enabled) return;
	try {
		const model = ctx.modelRegistry.find(config.provider, config.model);
		if (!model || model.api !== "typesafe-system-one") return;
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok) return;
		const headers = new Headers(model.headers);
		for (const [key, value] of Object.entries(auth.headers ?? {})) {
			if (value === null) headers.delete(key);
			else if (typeof value === "string") headers.set(key, value);
		}
		headers.set("content-type", "application/json");
		if (auth.apiKey && !headers.has("authorization")) headers.set("authorization", `Bearer ${auth.apiKey}`);
		const response = await transport(`${(auth.baseUrl ?? model.baseUrl).replace(/\/+$/, "")}/systemone`, {
			method: "POST",
			headers,
			body: JSON.stringify(classifierRequest(error, model.id)),
			signal: AbortSignal.timeout(config.timeoutMs),
		});
		if (!response.ok) return;
		const body = (await response.json()) as {
			answers?: { kind?: { type?: unknown; choice?: unknown; probabilities?: Record<string, unknown> } };
		};
		const answer = body.answers?.kind;
		if (answer?.type !== "choice" || typeof answer.choice !== "string" || !Object.hasOwn(ERROR_CLASSES, answer.choice)) return;
		const probability = answer.probabilities?.[answer.choice];
		if (
			typeof probability !== "number" ||
			!Number.isFinite(probability) ||
			probability < config.minProbability ||
			probability > 1
		)
			return;
		return answer.choice as ErrorClass;
	} catch {
		return;
	}
}
