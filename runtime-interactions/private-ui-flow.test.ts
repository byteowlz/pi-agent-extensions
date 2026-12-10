import { expect, test } from "bun:test";
import { PrivateUiBroker } from "../pi-tui-rpc/private-ui";
import type { PrivatePrompt, PrivateUiCall, PrivateUiRequestFrame } from "./private-ui";
import { PrivateUiFlow } from "./private-ui-flow";

const secret: PrivatePrompt = {
	kind: "secret",
	title: "Synthetic password",
	message: "No system authentication",
	timeoutMs: 2000,
	maxBytes: 64,
};
const choice: PrivatePrompt = {
	kind: "choice",
	title: "Synthetic SSH approval",
	message: "Only the named key",
	timeoutMs: 2000,
	options: [{ id: "allow", label: "Allow once" }],
};
const CANARY = "synthetic-private-flow-canary";
function fixture() {
	let controller: string | null = "phone";
	const frames: unknown[] = [];
	const broker = new PrivateUiBroker(
		(_client, frame) => frames.push(frame),
		(client) => controller === client,
		() => controller !== null
	);
	const invoke = (client: string, frame: unknown) => {
		const statuses: unknown[] = [];
		broker.handle(client, frame, (value) => statuses.push(value));
		return statuses;
	};
	for (const client of ["phone", "other"]) invoke(client, { type: "private_ui_attach", version: 1, secretInput: true });
	const flow = new PrivateUiFlow({
		emit: (_event, raw) => {
			const call = raw as PrivateUiCall;
			call.response = broker.request(call);
		},
	});
	const view = () =>
		frames.filter((frame) => (frame as { type: string }).type === "private_ui_request").at(-1) as PrivateUiRequestFrame;
	const answer = (value: unknown, client = "phone") => {
		const prompt = view();
		return invoke(client, {
			type: "private_ui_answer",
			requestId: prompt.requestId,
			presentationId: prompt.presentationId,
			answer: value,
		});
	};
	const local = async () => {
		throw new Error("Remote presentation must never fall back to a local dialog");
	};
	return {
		flow,
		broker,
		frames,
		invoke,
		view,
		answer,
		local,
		move: (client: string) => {
			controller = client;
			broker.leaseChanged();
		},
	};
}

test("choice then protected entry use one live controller and publish no values", async () => {
	const f = fixture();
	try {
		const approval = f.flow.ask(choice, f.local);
		f.answer({ kind: "choice", id: "allow" });
		expect(await approval).toEqual({ kind: "choice", id: "allow" });
		const pending = f.flow.ask(secret, f.local);
		expect(f.answer({ kind: "secret", value: CANARY }, "other")).toMatchObject([{ status: "not_controller" }]);
		expect(f.answer({ kind: "secret", value: CANARY })).toMatchObject([{ status: "accepted" }]);
		expect(await pending).toEqual({ kind: "secret", value: CANARY });
		expect(f.answer({ kind: "secret", value: CANARY })).toMatchObject([{ status: "stale" }]);
		expect(JSON.stringify(f.frames)).not.toContain(CANARY);
	} finally {
		f.flow.close();
		f.broker.reset();
	}
});

test("lease loss between approval and password invalidates the whole continuation", async () => {
	const f = fixture();
	try {
		const pending = f.flow.ask(choice, f.local);
		f.answer({ kind: "choice", id: "allow" });
		await pending;
		f.move("other");
		expect(f.flow.signal.aborted).toBe(true);
		expect(() => f.flow.check()).toThrow("cancelled");
		expect(f.flow.ask(secret, f.local)).rejects.toThrow("cancelled");
	} finally {
		f.flow.close();
		f.broker.reset();
	}
});

test("disconnect during entry cancels without exposing or reusing an answer", async () => {
	const f = fixture();
	try {
		const pending = f.flow.ask(secret, f.local);
		f.broker.disconnect("phone");
		await expect(pending).rejects.toThrow("cancelled");
		expect(f.flow.signal.aborted).toBe(true);
		expect(JSON.stringify(f.frames)).not.toContain(CANARY);
	} finally {
		f.flow.close();
		f.broker.reset();
	}
});

test("request/session cancellation closes the owning presentation", async () => {
	for (const fromSession of [false, true]) {
		const external = new AbortController();
		const lifetime = new AbortController();
		let call: PrivateUiCall | undefined;
		const flow = new PrivateUiFlow(
			{
				emit: (_event, value) => {
					call = value as PrivateUiCall;
					call.response = new Promise((resolve) =>
						call?.signal.addEventListener("abort", () => resolve({ kind: "cancel" }), { once: true })
					);
				},
			},
			external.signal,
			lifetime.signal
		);
		const pending = flow.ask(secret, async () => ({ kind: "cancel" }));
		(fromSession ? lifetime : external).abort();
		await expect(pending).rejects.toThrow("cancelled");
		expect(call?.signal.aborted).toBe(true);
		flow.close();
	}
});
