import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { requestRecoveryWake } from "../pi-error-recovery/wake.js";
import { registerRecoveryWakeBridge } from "./recovery.js";

test("bridge rejects JSON-only action proposals and duplicate claims; absent scheduler never grants a wake", async () => {
	const handlers: ((data: unknown) => void)[] = [];
	const pi = {
		events: {
			on: (_name: string, handler: (data: unknown) => void) => {
				handlers.push(handler);
				return () => undefined;
			},
			emit: (_name: string, data: unknown) => {
				for (const handler of handlers) handler(data);
			},
		},
	} as unknown as ExtensionAPI;
	const input = {
		sessionId: "fixture",
		due: Date.now() + 60_000,
		guard: () => true,
		resume: () => {
			throw Error("must not run");
		},
	};
	expect(await requestRecoveryWake(pi, input)).toBeNull();
	let creates = 0;
	let reads = 0;
	const bridge = {
		context: () => {
			reads++;
			return undefined;
		},
		create: () => {
			creates++;
			return { cancel: () => undefined };
		},
	};
	registerRecoveryWakeBridge(pi, bridge);
	registerRecoveryWakeBridge(pi, bridge);
	const json = { sessionId: "fixture", token: "00000000-0000-4000-8000-000000000001", due: Date.now() + 60_000 };
	pi.events.emit("pi-schedule:recovery-wake", json);
	expect(json).not.toHaveProperty("handle");
	expect(await requestRecoveryWake(pi, input)).toBeNull();
	expect(creates).toBe(0);
	expect(reads).toBe(1);
});
