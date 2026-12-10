import { describe, expect, test } from "bun:test";
import { PrivateUiBroker } from "../pi-tui-rpc/private-ui";
import { PRIVATE_UI_EVENT, type PrivateUiCall } from "../runtime-interactions/private-ui";
import { relaySpawnApproval } from "./spawn-relay";

/**
 * Owner 2026-12-06 (oqto-mobile trx-s8k6): a subagent approval must be visible and
 * answerable from the phone, not only in the terminal. It goes through the same broker
 * as sudo, SSH and kyz prompts; the terminal modal stays the local presenter.
 */
type Frame = {
	type: string;
	requestId?: string;
	presentationId?: string;
	prompt?: { kind: string; title: string; message: string };
};

function bridge(remote: boolean) {
	const frames: Frame[] = [];
	const broker = new PrivateUiBroker(
		(_client, frame) => frames.push(frame as Frame),
		(client) => remote && client === "phone",
		() => remote
	);
	broker.handle("phone", { type: "private_ui_attach", version: 1, secretInput: true }, () => undefined);
	const events = {
		emit: (name: string, value: unknown) => {
			if (name !== PRIVATE_UI_EVENT) return;
			const call = value as PrivateUiCall;
			call.response = broker.request(call);
		},
	};
	const request = async () => {
		for (let i = 0; i < 200; i++) {
			const found = frames.filter((f) => f.type === "private_ui_request").at(-1);
			if (found) return found;
			await Bun.sleep(1);
		}
		throw new Error("no protected request");
	};
	const answer = async (id: string) => {
		const view = await request();
		const replies: unknown[] = [];
		broker.handle(
			"phone",
			{
				type: "private_ui_answer",
				requestId: view.requestId,
				presentationId: view.presentationId,
				answer: { kind: "choice", id },
			},
			(reply) => replies.push(reply)
		);
		return replies;
	};
	return { broker, frames, events, request, answer };
}

const detail = "Tab: synthetic\nKind: pi\nModel: synthetic/model\u0007\n\nTask:\nCheck the fixture";

describe("subagent approval over the protected flow", () => {
	for (const [choice, ok] of [
		["allow", true],
		["deny", false],
	] as const) {
		test(`the client holding input sees it as waiting and its ${choice} decides; the terminal modal never opens`, async () => {
			const b = bridge(true);
			let localCalls = 0;
			const pending = relaySpawnApproval({
				events: b.events,
				signal: new AbortController().signal,
				detail,
				waitMs: 60_000,
				onTimeoutAllow: false,
				local: async () => {
					localCalls++;
					return { ok: true };
				},
			});
			const view = await b.request();
			expect(view.prompt?.kind).toBe("choice");
			expect(view.prompt?.title).toBe("Spawn subagent?");
			expect(view.prompt?.message).not.toContain("\u0007");
			expect(b.broker.waiting()).toEqual([{ kind: "choice", title: "Spawn subagent?", expiresAt: expect.any(Number) }]);
			await b.answer(choice);
			expect(await pending).toEqual({ ok });
			expect(localCalls).toBe(0);
			expect(b.broker.waiting()).toEqual([]);
		});
	}

	test("with the terminal holding input, the terminal modal answers and may change the model", async () => {
		const b = bridge(false);
		const decision = await relaySpawnApproval({
			events: b.events,
			signal: new AbortController().signal,
			detail,
			waitMs: 60_000,
			onTimeoutAllow: false,
			local: async () => ({ ok: true, model: "synthetic/other" }),
		});
		expect(decision).toEqual({ ok: true, model: "synthetic/other" });
	});

	test("an unanswered round is asked again until the configured wait ends in its decision", async () => {
		for (const onTimeoutAllow of [false, true]) {
			const b = bridge(true);
			const started = Date.now();
			const decision = await relaySpawnApproval({
				events: b.events,
				signal: new AbortController().signal,
				detail,
				waitMs: 120,
				onTimeoutAllow,
				maxRoundMs: 40,
				local: async () => ({ ok: true }),
			});
			expect(decision).toEqual({ ok: onTimeoutAllow });
			expect(Date.now() - started).toBeGreaterThanOrEqual(115);
			expect(b.frames.filter((f) => f.type === "private_ui_request").length).toBeGreaterThanOrEqual(3);
			expect(b.broker.waiting()).toEqual([]);
		}
	});

	test("an abort or a client that cannot present protected entry denies", async () => {
		const aborted = new AbortController();
		aborted.abort();
		expect(
			await relaySpawnApproval({
				events: bridge(true).events,
				signal: aborted.signal,
				detail,
				waitMs: 60_000,
				onTimeoutAllow: true,
				local: async () => ({ ok: true }),
			})
		).toEqual({ ok: false });
		const unattached = new PrivateUiBroker(
			() => undefined,
			() => false,
			() => true
		);
		const events = {
			emit: (_name: string, value: unknown) => {
				(value as PrivateUiCall).response = unattached.request(value as PrivateUiCall);
			},
		};
		expect(
			await relaySpawnApproval({
				events,
				signal: new AbortController().signal,
				detail,
				waitMs: 60_000,
				onTimeoutAllow: true,
				local: async () => ({ ok: true }),
			})
		).toEqual({ ok: false });
	});
});
