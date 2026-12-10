import { describe, expect, spyOn, test } from "bun:test";
import {
	type PrivateAnswer,
	type PrivatePrompt,
	type PrivateUiCall,
	presentPrivateUi,
	validPrivateAnswer,
	validPrivatePrompt,
} from "../runtime-interactions/private-ui";
import { PrivateUiBroker } from "./private-ui";
import { safeParseLine } from "./protocol";

const CANARY = "private_ui_synthetic_canary_7ca1";
const prompt: PrivatePrompt = {
	kind: "secret",
	title: "Credential",
	message: "Release one selected field for this session",
	timeoutMs: 2000,
	maxBytes: 128,
};
type View = { type: string; requestId: string; presentationId: string; prompt: PrivatePrompt; controller: string };
function fixture(initialOwner: string | null = "a") {
	let owner = initialOwner;
	const frames: Array<{ client: string; frame: unknown }> = [];
	const broker = new PrivateUiBroker(
		(client, frame) => frames.push({ client, frame }),
		(id) => owner === id,
		() => owner !== null
	);
	const invoke = (client: string, frame: unknown) => {
		const replies: unknown[] = [];
		expect(broker.handle(client, frame, (reply) => replies.push(reply))).toBe(true);
		return replies;
	};
	const attach = (client: string) => invoke(client, { type: "private_ui_attach", version: 1, secretInput: true });
	attach("a");
	attach("b");
	const view = (client = "a") => {
		const found = frames
			.filter((item) => item.client === client && (item.frame as { type?: string }).type === "private_ui_request")
			.at(-1)?.frame;
		expect(found).toBeDefined();
		return found as View;
	};
	const answer = (client: string, v = view(), value: unknown = { kind: "secret", value: CANARY }) =>
		invoke(client, { type: "private_ui_answer", requestId: v.requestId, presentationId: v.presentationId, answer: value });
	const request = (overrides: Partial<PrivateUiCall> = {}) =>
		broker.request({ prompt, signal: new AbortController().signal, local: async () => ({ kind: "cancel" }), ...overrides });
	return {
		broker,
		frames,
		invoke,
		attach,
		view,
		answer,
		request,
		owner: (id: string | null) => {
			owner = id;
			broker.leaseChanged();
		},
	};
}
const status = (value: string) => [{ type: "private_ui_status", version: 1, status: value }];

describe("private human UI lane", () => {
	test("only the live negotiated input controller can answer; replies and observer frames are value-free", async () => {
		const f = fixture();
		const result = f.request();
		const v = f.view();
		expect(f.answer("stranger", v)).toEqual(status("not_attached"));
		expect(f.answer("b", v)).toEqual(status("not_controller"));
		expect(f.answer("a", v)).toEqual(status("accepted"));
		expect(await result).toEqual({ kind: "secret", value: CANARY });
		expect(f.answer("a", v)).toEqual(status("stale"));
		expect(JSON.stringify(f.frames)).not.toContain(CANARY);
		expect(JSON.stringify(f.frames)).not.toContain('"answer"');
	});

	test("choice answers cannot smuggle a value or widen an enum", async () => {
		const f = fixture();
		const choice: PrivatePrompt = {
			kind: "choice",
			title: "Release saved field",
			message: "Storage is not release permission",
			timeoutMs: 2000,
			options: [
				{ id: "allow", label: "Allow this session" },
				{ id: "deny", label: "Decline" },
			],
		};
		const result = f.request({ prompt: choice });
		expect(f.answer("a", f.view(), { kind: "choice", id: "allow", value: CANARY })).toEqual(status("invalid_answer"));
		expect(f.answer("a", f.view(), { kind: "choice", id: "forever" })).toEqual(status("invalid_answer"));
		expect(f.answer("a", f.view(), { kind: "choice", id: "deny" })).toEqual(status("accepted"));
		expect(await result).toEqual({ kind: "choice", id: "deny" });
		expect(JSON.stringify(f.frames)).not.toContain(CANARY);
	});

	test("late local completion cannot win after explicit remote claim", async () => {
		const f = fixture(null);
		let complete: ((answer: PrivateAnswer) => void) | undefined;
		let localSignal: AbortSignal | undefined;
		const result = f.request({
			local: (signal) => {
				localSignal = signal;
				return new Promise((resolve) => {
					complete = resolve;
				});
			},
		});
		await Promise.resolve();
		const old = f.view();
		f.owner("a");
		expect(f.invoke("a", { type: "private_ui_claim", requestId: old.requestId, presentationId: old.presentationId })).toEqual(
			status("claimed")
		);
		expect(localSignal?.aborted).toBe(true);
		complete?.({ kind: "secret", value: "stale-local-value" });
		await Promise.resolve();
		expect(f.answer("a", old)).toEqual(status("stale"));
		expect(f.answer("a", f.view())).toEqual(status("accepted"));
		expect(await result).toEqual({ kind: "secret", value: CANARY });
	});

	test("late local rejection cannot cancel a claimed remote dialog", async () => {
		const f = fixture(null);
		let reject: ((error: Error) => void) | undefined;
		const result = f.request({
			local: () =>
				new Promise((_resolve, fail) => {
					reject = fail;
				}),
		});
		await Promise.resolve();
		const old = f.view();
		f.owner("a");
		f.invoke("a", { type: "private_ui_claim", requestId: old.requestId, presentationId: old.presentationId });
		reject?.(new Error(CANARY));
		await Promise.resolve();
		await Promise.resolve();
		expect(f.answer("a")).toEqual(status("accepted"));
		expect(await result).toEqual({ kind: "secret", value: CANARY });
		expect(JSON.stringify(f.frames)).not.toContain(CANARY);
	});

	test("disconnect/reconnect does not restore a pending answer or grant", async () => {
		const f = fixture();
		const result = f.request();
		const old = f.view();
		f.broker.disconnect("a");
		expect(await result).toEqual({ kind: "cancel" });
		f.attach("new-a");
		f.owner("new-a");
		expect(f.answer("new-a", old)).toEqual(status("stale"));
		const fresh = f.request();
		expect(f.view("new-a").requestId).not.toBe(old.requestId);
		f.answer("new-a", f.view("new-a"));
		expect(await fresh).toEqual({ kind: "secret", value: CANARY });
	});

	test("lease loss, source abort and lifecycle reset invalidate pending requests", async () => {
		for (const action of ["lease", "abort", "reset"] as const) {
			const f = fixture();
			const abort = new AbortController();
			const result = f.request({ signal: abort.signal });
			const old = f.view();
			if (action === "lease") f.owner(null);
			if (action === "abort") abort.abort();
			if (action === "reset") f.broker.reset();
			expect(await result).toEqual({ kind: "cancel" });
			expect(f.answer("a", old)).toEqual(status("stale"));
		}
	});

	test("expiration and backward wall-clock changes fail closed", async () => {
		const f = fixture();
		const expired = f.request({ prompt: { ...prompt, timeoutMs: 5 } });
		const old = f.view();
		await Bun.sleep(15);
		expect(await expired).toEqual({ kind: "cancel" });
		expect(f.answer("a", old)).toEqual(status("stale"));
		const pending = f.request();
		const clock = spyOn(Date, "now").mockReturnValue(Date.now() - 60_000);
		try {
			expect(f.answer("a")).toEqual(status("expired"));
		} finally {
			clock.mockRestore();
		}
		expect(await pending).toEqual({ kind: "cancel" });
	});

	test("remote clients without protected-entry negotiation cannot downgrade", async () => {
		const f = fixture("unsupported");
		let called = false;
		expect(
			await f.request({
				local: async () => {
					called = true;
					return { kind: "secret", value: CANARY };
				},
			})
		).toEqual({ kind: "unavailable" });
		expect(called).toBe(false);
		expect(f.invoke("unsupported", { type: "private_ui_attach", version: 1, secretInput: false, value: CANARY })).toEqual(
			status("unsupported")
		);
	});

	test("invalid/oversized/control-character answers never enter generic dispatch or an echo", async () => {
		const f = fixture();
		const result = f.request();
		for (const answer of [
			{ kind: "secret", value: CANARY, extra: "field" },
			{ kind: "secret", value: "x".repeat(129) },
			{ kind: "secret", value: "bad\ninput" },
			{ kind: "cancel", value: CANARY },
		])
			expect(f.answer("a", f.view(), answer)).toEqual(status("invalid_answer"));
		expect(f.invoke("a", { type: "private_ui_unknown", requestId: CANARY, value: CANARY })).toEqual(status("stale"));
		expect(safeParseLine(`{"type":"private_ui_answer","answer":"${CANARY}`)).toEqual({
			ok: false,
			error: "invalid JSON",
			empty: false,
		});
		f.answer("a", f.view(), { kind: "cancel" });
		expect(await result).toEqual({ kind: "cancel" });
		expect(JSON.stringify(f.frames)).not.toContain(CANARY);
	});

	test("presentation metadata is pinned; mutation cannot alter the approved target", async () => {
		const f = fixture();
		const source = { ...prompt };
		const pending = f.request({ prompt: source });
		source.title = "Changed target";
		expect(f.view().prompt.title).toBe("Credential");
		f.answer("a");
		expect(await pending).toEqual({ kind: "secret", value: CANARY });
	});

	test("common presenter routes the TUI and RPC through the same request without recording an answer", async () => {
		let localCalls = 0;
		const call = {
			prompt,
			signal: new AbortController().signal,
			local: async () => {
				localCalls += 1;
				return { kind: "secret" as const, value: CANARY };
			},
		};
		expect(await presentPrivateUi(undefined, call)).toEqual({ kind: "secret", value: CANARY });
		const f = fixture();
		const result = presentPrivateUi(
			{
				emit: (_event, payload) => {
					const request = payload as PrivateUiCall;
					request.response = f.broker.request(request);
				},
			},
			call
		);
		f.answer("a");
		expect(await result).toEqual({ kind: "secret", value: CANARY });
		expect(localCalls).toBe(1);
		expect(JSON.stringify(f.frames)).not.toContain(CANARY);
	});

	test("failed renegotiation removes the previous protected-entry acceptance and pending reply", async () => {
		const f = fixture();
		const result = f.request();
		const old = f.view();
		expect(f.invoke("a", { type: "private_ui_attach", version: 2, secretInput: false })).toEqual(status("unsupported"));
		expect(await result).toEqual({ kind: "cancel" });
		expect(f.answer("a", old)).toEqual(status("not_attached"));
		expect(await f.request()).toEqual({ kind: "unavailable" });
	});

	test("strict bounded prompt/answer shapes reject unsupported features and hidden value fields", () => {
		expect(validPrivatePrompt(prompt)).toBe(true);
		for (const p of [
			{ ...prompt, timeoutMs: 120_001 },
			{ ...prompt, maxBytes: 16_385 },
			{ ...prompt, value: CANARY },
			{ ...prompt, title: "bad\u001btitle" },
		])
			expect(validPrivatePrompt(p)).toBe(false);
		expect(validPrivateAnswer({ kind: "choice", id: "allow" }, prompt)).toBe(false);
	});
});

/** Owner 2026-12-06: a waiting protected prompt must be findable from anywhere, not only
 * by a client attached to this Session. `waiting()` is the value-free summary for get_state. */
describe("waiting protected prompts", () => {
	test("lists open prompts by kind, title and expiry, in request order, without message or values", async () => {
		const f = fixture(null);
		expect(f.broker.waiting()).toEqual([]);
		const before = Date.now();
		const first = f.request({ local: () => new Promise(() => undefined) });
		const choice: PrivatePrompt = {
			kind: "choice",
			title: "Spawn subagent?",
			message: `Allow ${CANARY}`,
			timeoutMs: 5000,
			options: [
				{ id: "allow", label: "Allow" },
				{ id: "deny", label: "Deny" },
			],
		};
		f.request({ prompt: choice, local: () => new Promise(() => undefined) });
		const waiting = f.broker.waiting();
		expect(waiting.map((item) => [item.kind, item.title])).toEqual([
			["secret", "Credential"],
			["choice", "Spawn subagent?"],
		]);
		expect(waiting[0].expiresAt).toBeGreaterThanOrEqual(before + prompt.timeoutMs);
		expect(waiting[1].expiresAt).toBeGreaterThanOrEqual(before + 5000);
		expect(JSON.stringify(waiting)).not.toContain(CANARY);
		expect(JSON.stringify(waiting)).not.toContain("Release one selected field");
		f.broker.reset();
		expect(await first).toEqual({ kind: "cancel" });
		expect(f.broker.waiting()).toEqual([]);
	});

	test("an answered or expired prompt is no longer waiting", async () => {
		const f = fixture();
		const result = f.request();
		expect(f.broker.waiting()).toHaveLength(1);
		expect(f.answer("a")).toEqual(status("accepted"));
		await result;
		expect(f.broker.waiting()).toEqual([]);
		const short = f.request({ prompt: { ...prompt, timeoutMs: 1 } });
		await short;
		expect(f.broker.waiting()).toEqual([]);
	});
});
