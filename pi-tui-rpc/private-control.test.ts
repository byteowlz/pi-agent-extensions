import { expect, spyOn, test } from "bun:test";
import type { PrivateControlCall } from "../runtime-interactions/private-ui";
import { PrivateControls } from "./private-control";

const FRAME = { type: "private_ui_control", version: 1, namespace: "kyz", action: "status", params: {} };
const CANARY = "synthetic-private-control-error-canary-3921";
function fixture(dispatch: (call: Omit<PrivateControlCall, "context" | "response">) => Promise<unknown>) {
	const controller = new AbortController();
	const owner = { key: {}, signal: controller.signal };
	const frames: unknown[] = [];
	const controls = new PrivateControls(
		(_client, frame) => frames.push(frame),
		(client) => (client === "owner" && !owner.signal.aborted ? owner : undefined),
		dispatch
	);
	const send = (client = "owner", frame: unknown = FRAME) => controls.handle(client, frame, (reply) => frames.push(reply));
	return { controller, owner, frames, controls, send };
}

test("public actions require a live controller and exact frame shape; successful replies contain only domain metadata", async () => {
	let called = 0;
	const f = fixture(async () => {
		called++;
		return { status: "ok", grants: [{ name: "SERVICE_API_KEY", expires_at: "synthetic" }] };
	});
	expect(f.send("observer")).toBe(true);
	expect(f.frames).toEqual([{ type: "private_ui_status", version: 1, status: "not_controller" }]);
	f.send("owner", { ...FRAME, approved: true, value: CANARY });
	expect(called).toBe(0);
	f.send();
	await Bun.sleep(1);
	expect(called).toBe(1);
	const started = f.frames.find((v) => (v as { type: string }).type === "private_ui_control_started") as { operationId: string };
	expect(started.operationId).toMatch(/^[a-f0-9-]{36}$/);
	expect(f.frames.at(-1)).toEqual({
		type: "private_ui_control_result",
		version: 1,
		operationId: started.operationId,
		result: { status: "ok", grants: [{ name: "SERVICE_API_KEY", expires_at: "synthetic" }] },
	});
	expect(JSON.stringify(f.frames)).not.toContain(CANARY);
});

test("owner loss cancels the whole operation between dialogs; late handler success cannot revive it", async () => {
	let complete: ((value: unknown) => void) | undefined;
	let signal: AbortSignal | undefined;
	const f = fixture(async (call) => {
		signal = call.signal;
		return new Promise((resolve) => {
			complete = resolve;
		});
	});
	f.send();
	await Bun.sleep(1);
	f.controller.abort();
	expect(signal?.aborted).toBe(true);
	const before = structuredClone(f.frames);
	complete?.({ status: "granted" });
	await Bun.sleep(1);
	expect(f.frames).toEqual(before);
	expect((f.frames.at(-1) as { result: unknown }).result).toEqual({ status: "cancelled" });
});

test("wall deadline/backward clock reject late success even before a timer callback", async () => {
	for (const shift of [120_001, -120_001]) {
		let complete: ((value: unknown) => void) | undefined;
		const f = fixture(
			async () =>
				new Promise((resolve) => {
					complete = resolve;
				})
		);
		f.send();
		await Bun.sleep(1);
		const now = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(now + shift);
		try {
			complete?.({ status: "granted" });
			await Bun.sleep(1);
			expect((f.frames.at(-1) as { result: unknown }).result).toEqual({ status: "expired" });
		} finally {
			clock.mockRestore();
			f.controls.reset();
		}
	}
});

test("expired controls do not dispatch a domain operation", async () => {
	let called = false;
	const f = fixture(async () => {
		called = true;
		return { status: "ok" };
	});
	f.send();
	const now = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(now + 120_001);
	try {
		await Bun.sleep(1);
		expect(called).toBe(false);
		expect((f.frames.at(-1) as { result: unknown }).result).toEqual({ status: "expired" });
	} finally {
		clock.mockRestore();
		f.controls.reset();
	}
});

test("handler errors and reset are fixed, value-free failures", async () => {
	const f = fixture(async () => {
		throw new Error(CANARY);
	});
	f.send();
	await Bun.sleep(1);
	expect((f.frames.at(-1) as { result: unknown }).result).toEqual({ status: "failed" });
	expect(JSON.stringify(f.frames)).not.toContain(CANARY);
	const pending = fixture(
		async () =>
			new Promise(() => {
				/* Simulate a stalled domain handler. */
			})
	);
	pending.send();
	await Bun.sleep(1);
	pending.controls.reset();
	expect((pending.frames.at(-1) as { result: unknown }).result).toEqual({ status: "cancelled" });
});
