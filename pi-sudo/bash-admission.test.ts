import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import activate from "./index.js";

type Hook = (event: unknown, ctx: object) => Promise<unknown>;

test("bash admission errors return a native block rather than escaping", async () => {
	const hooks = new Map<string, Hook>();
	activate({
		on: (name: string, handler: Hook) => hooks.set(name, handler),
		registerCommand: () => {},
		registerTool: () => {},
	} as unknown as ExtensionAPI);
	const handler = hooks.get("tool_call");
	if (!handler) throw new Error("Missing bash guard");
	const event = (input: unknown) => ({ type: "tool_call", toolName: "bash", input });
	expect(await handler(event({ command: "printf fixture" }), {})).toBeUndefined();
	expect(await handler(event({ command: 4 }), {})).toMatchObject({ block: true });
	const unavailable = {
		get command() {
			throw new Error("Synthetic check failure");
		},
	};
	expect(await handler(event(unavailable), {})).toMatchObject({ block: true });
});
