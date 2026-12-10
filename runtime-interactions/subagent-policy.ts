/**
 * Subagent policy over the Pi event bus (owner 2026-12-07, oqto-mobile trx-v9d5).
 *
 * pi-session-tools owns the subagent settings; pi-tui-rpc serves the canonical
 * `policy_read`/`policy_apply` runtime interactions. Extensions do not share module
 * state, so the bridge emits a call on the bus and the owner answers it, the same way
 * pending access waits are collected. No owner on the bus means the family stays
 * unavailable; nothing here decides or widens anything.
 */
import type { PolicyApplyOperation, PolicyApplyResult, PolicyEnginePort } from "./interaction-port.js";
import type { RuntimePermissionPolicy } from "./protocol/runtime-interactions/v1/RuntimePermissionPolicy.js";

export const SUBAGENT_POLICY_EVENT = "oqto:subagent-policy/v1";

export type SubagentPolicyCall =
	| { op: "probe"; owned?: boolean }
	| { op: "read"; response?: Promise<RuntimePermissionPolicy> }
	| { op: "apply"; operation: PolicyApplyOperation; response?: Promise<PolicyApplyResult> };

export interface SubagentPolicyEvents {
	emit(event: string, value: unknown): void;
	on?(event: string, handler: (value: unknown) => void): unknown;
}

/** True when an owner answers on this bus now; checked per request, never cached. */
export function subagentPolicyOwned(events: SubagentPolicyEvents | undefined): boolean {
	if (!events) return false;
	const probe: { op: "probe"; owned?: boolean } = { op: "probe" };
	try {
		events.emit(SUBAGENT_POLICY_EVENT, probe);
	} catch {
		return false;
	}
	return probe.owned === true;
}

/** The bridge's port: forwards to whichever extension owns the policy. */
export function subagentPolicyPort(events: SubagentPolicyEvents): PolicyEnginePort {
	return {
		available: () => subagentPolicyOwned(events),
		async read() {
			const call: SubagentPolicyCall = { op: "read" };
			events.emit(SUBAGENT_POLICY_EVENT, call);
			if (!call.response) throw new Error("No subagent policy owner");
			return await call.response;
		},
		async apply(operation) {
			const call: SubagentPolicyCall = { op: "apply", operation: structuredClone(operation) };
			events.emit(SUBAGENT_POLICY_EVENT, call);
			if (!call.response) return { kind: "rejected", code: "engine_failure" };
			return await call.response;
		},
	};
}

/** The owner side: answer calls on the bus. Returns an unsubscribe when the bus offers one. */
export function serveSubagentPolicy(
	events: SubagentPolicyEvents | undefined,
	owner: { read(): Promise<RuntimePermissionPolicy>; apply(operation: PolicyApplyOperation): Promise<PolicyApplyResult> }
): unknown {
	return events?.on?.(SUBAGENT_POLICY_EVENT, (value) => {
		if (!value || typeof value !== "object") return;
		const call = value as SubagentPolicyCall;
		if (call.op === "probe") {
			call.owned = true;
			return;
		}
		if (call.response) return;
		if (call.op === "read") (call as { response?: Promise<RuntimePermissionPolicy> }).response = owner.read();
		else if (call.op === "apply") call.response = owner.apply(call.operation);
	});
}
