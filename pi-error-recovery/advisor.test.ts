import { expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { advise } from "./advisor.js";
const config = { enabled: true, provider: "fixture", model: "d3", minProbability: 0.9, timeoutMs: 100 };
const ctx = {
	modelRegistry: {
		find: () => ({ id: "d3", api: "typesafe-system-one", baseUrl: "http://unused.invalid", headers: { "x-remove": "stale" } }),
		getApiKeyAndHeaders: async () => ({
			ok: true,
			apiKey: "fixture-token",
			baseUrl: "http://fixture.invalid/v1",
			headers: { "x-extra": "resolved", "x-remove": null },
		}),
	},
} as unknown as ExtensionContext;

test("advisor uses resolved registry authentication and sends redacted error-only data", async () => {
	let calls = 0;
	const transport = (async (url: string | URL | Request, init?: RequestInit) => {
		calls++;
		expect(String(url)).toBe("http://fixture.invalid/v1/systemone");
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe("Bearer fixture-token");
		expect(headers.get("x-extra")).toBe("resolved");
		expect(headers.has("x-remove")).toBe(false);
		expect(String(init?.body)).not.toContain("PRIVATE TRANSCRIPT");
		return Response.json({
			answers: { kind: { type: "choice", choice: "usage_limit", probabilities: { usage_limit: 0.95 }, confidence: 0.4 } },
		});
	}) as typeof fetch;
	expect(
		await advise('400 {"error":{"message":"Usage limit reached","input":"PRIVATE TRANSCRIPT"}}', ctx, config, transport)
	).toBe("usage_limit");
	expect(calls).toBe(1);
});
test("entropy confidence cannot substitute for winning probability, and malformed advice abstains", async () => {
	for (const answer of [
		{ type: "choice", choice: "usage_limit", confidence: 1 },
		{ type: "choice", choice: "usage_limit", probabilities: { usage_limit: 0.89 }, confidence: 1 },
		{ type: "choice", choice: "usage_limit", probabilities: { usage_limit: 1.1 } },
		{ type: "choice", choice: "constructor", probabilities: { constructor: 1 } },
		{ type: "choice", choice: "unknown", probabilities: { unknown: 1 } },
	]) {
		expect(
			await advise("fixture", ctx, config, (async () => Response.json({ answers: { kind: answer } })) as typeof fetch)
		).toBeUndefined();
	}
	expect(
		await advise("fixture", ctx, { ...config, enabled: false }, (() => {
			throw Error("must not call");
		}) as typeof fetch)
	).toBeUndefined();
	expect(
		await advise("fixture", ctx, config, (async () => new Response("error", { status: 503 })) as typeof fetch)
	).toBeUndefined();
});
