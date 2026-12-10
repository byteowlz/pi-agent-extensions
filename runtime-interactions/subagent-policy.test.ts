import { expect, test } from "bun:test";
import { serveSubagentPolicy, subagentPolicyOwned, subagentPolicyPort } from "./subagent-policy";

/** The bridge reaches pi-session-tools over the bus; without an owner nothing answers. */
test("the bridge port forwards to the owner on the bus and reports when there is none", async () => {
	const handlers: Array<(value: unknown) => void> = [];
	const events = {
		emit: (_name: string, value: unknown) => {
			for (const handler of handlers) handler(value);
		},
		on: (_name: string, handler: (value: unknown) => void) => handlers.push(handler),
	};
	const port = subagentPolicyPort(events);
	expect(subagentPolicyOwned(events)).toBe(false);
	expect(port.available?.()).toBe(false);
	expect(await port.apply({ expected: { generation: "g", revision: 1 }, scope: "session", changes: [] })).toEqual({
		kind: "rejected",
		code: "engine_failure",
	});
	const policy = { synthetic: true } as never;
	const seen: unknown[] = [];
	serveSubagentPolicy(events, {
		read: async () => policy,
		apply: async (operation) => {
			seen.push(operation);
			return { kind: "rejected", code: "policy_denied" };
		},
	});
	expect(port.available?.()).toBe(true);
	expect(await port.read()).toBe(policy);
	const operation = { expected: { generation: "g", revision: 1 }, scope: "defaults" as const, changes: [] };
	expect(await port.apply(operation)).toEqual({ kind: "rejected", code: "policy_denied" });
	expect(seen).toEqual([operation]);
	expect(seen[0]).not.toBe(operation);
});
