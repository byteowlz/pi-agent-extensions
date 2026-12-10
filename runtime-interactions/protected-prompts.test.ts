import { expect, test } from "bun:test";
import {
	type ProtectedPrompt,
	ProtectedPromptFlow,
	protectedSnapshotAccepts,
	validProtectedAnswer,
	validProtectedPrompt,
	validProtectedSnapshot,
} from "./protected-prompts.js";
import corpus from "./protocol/protected-prompts/v1/fixtures.json";

const prompt: ProtectedPrompt = {
	kind: "secret",
	title: "Protected entry",
	message: "Synthetic exact operation",
	timeoutMs: 1000,
	maxBytes: 64,
};
const canary = "synthetic-private-canary";
test("same generated corpus agrees with canonical Rust prompt/answer semantics", () => {
	const prompts = new Map<string, ProtectedPrompt>();
	for (const item of corpus.prompts) {
		expect(validProtectedPrompt(item.value), item.name).toBe(item.valid);
		if (validProtectedPrompt(item.value)) prompts.set(item.name, item.value);
	}
	for (const item of corpus.answers) {
		const source = prompts.get(item.prompt);
		if (!source) throw new Error("Synthetic corpus prompt missing");
		expect(validProtectedAnswer(item.value, source), item.name).toBe(item.valid);
	}
});
test("host-neutral state requires exact current source/presentation and active controller", () => {
	const snapshot = {
		version: 1,
		availability: "ready",
		generation: "epoch-1",
		requests: [{ requestId: "r", presentationId: "p", expiresAt: 2000, canAnswer: true, prompt }],
	};
	const reply = {
		version: 1,
		generation: "epoch-1",
		requestId: "r",
		presentationId: "p",
		answer: { kind: "secret", value: canary },
	};
	expect(protectedSnapshotAccepts(snapshot, reply, 1000)).toBe(true);
	for (const change of [
		{ generation: "epoch-2" },
		{ requestId: "r2" },
		{ presentationId: "p2" },
		{ grant: true },
		{ version: 2 },
	])
		expect(protectedSnapshotAccepts(snapshot, { ...reply, ...change }, 1000)).toBe(false);
	expect(protectedSnapshotAccepts(snapshot, reply, 2000)).toBe(false);
	expect(protectedSnapshotAccepts({ ...snapshot, requests: [{ ...snapshot.requests[0], canAnswer: false }] }, reply, 1000)).toBe(
		false
	);
	expect(validProtectedSnapshot({ version: 1, availability: "unsupported", generation: null, requests: [] }, 1000)).toBe(true);
	expect(protectedSnapshotAccepts({ version: 1, availability: "unsupported", generation: null, requests: [] }, reply, 1000)).toBe(
		false
	);
});
test("independent host presenter works without Pi API/events/socket and preserves exact answer", async () => {
	const flow = new ProtectedPromptFlow();
	const owner = { key: {}, signal: new AbortController().signal };
	try {
		for (let i = 0; i < 2; i++) {
			const answer = await flow.ask(prompt, async (call) => {
				call.onOwner(owner);
				return { kind: "secret", value: "  exact whitespace  " };
			});
			expect(answer).toEqual({ kind: "secret", value: "  exact whitespace  " });
		}
	} finally {
		flow.close();
	}
});
test("later presenter cannot borrow an earlier live owner's custody without binding", async () => {
	const flow = new ProtectedPromptFlow();
	try {
		await flow.ask(prompt, async (call) => {
			call.onOwner({ key: {}, signal: new AbortController().signal });
			return { kind: "cancel" };
		});
		expect(await flow.ask(prompt, async () => ({ kind: "secret", value: canary }))).toEqual({ kind: "cancel" });
	} finally {
		flow.close();
	}
});
test("deadline cancels even a noncooperative presenter and never leaks its error", async () => {
	const flow = new ProtectedPromptFlow();
	try {
		await expect(
			flow.ask(
				{ ...prompt, timeoutMs: 10 },
				() =>
					new Promise(() => {
						/* Deliberately noncooperative presenter. */
					})
			)
		).rejects.toThrow("expired");
		expect(flow.signal.aborted).toBe(true);
	} finally {
		flow.close();
	}
	const errors = new ProtectedPromptFlow();
	try {
		await expect(
			errors.ask(prompt, async () => {
				throw new Error(canary);
			})
		).rejects.not.toThrow(canary);
	} finally {
		errors.close();
	}
});
test("source loss cancels during gaps; a different host cannot continue partially answered consent", async () => {
	const flow = new ProtectedPromptFlow();
	const alive = new AbortController();
	await flow.ask(prompt, async (call) => {
		call.onOwner({ key: {}, signal: alive.signal });
		return { kind: "cancel" };
	});
	alive.abort();
	await expect(flow.ask(prompt, async () => ({ kind: "secret", value: canary }))).rejects.toThrow("cancelled");
	flow.close();
});
