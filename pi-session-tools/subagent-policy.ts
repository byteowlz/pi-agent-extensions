/**
 * Subagent settings as the canonical runtime policy (owner 2026-12-07, oqto-mobile
 * trx-v9d5 Subagents panel; contract Core 49f43db60, oqto-8ky7).
 *
 * Pure projection and change logic; index.ts supplies the real config, session state
 * and side effects. Tightening applies at once. Anything that gives subagents more
 * room (spawning on, Auto, auto-allow on timeout, a higher allowance, more models or
 * kinds) is a widening and the caller must ask the human before applying it.
 */
import type { PolicyApplyOperation } from "../runtime-interactions/interaction-port.js";
import type { RuntimePermissionPolicy } from "../runtime-interactions/protocol/runtime-interactions/v1/RuntimePermissionPolicy.js";
import type { RuntimePolicyChange } from "../runtime-interactions/protocol/runtime-interactions/v1/RuntimePolicyChange.js";
import type { RuntimePolicyLoadout } from "../runtime-interactions/protocol/runtime-interactions/v1/RuntimePolicyLoadout.js";
import type { RuntimePolicyValues } from "../runtime-interactions/protocol/runtime-interactions/v1/RuntimePolicyValues.js";
import type { RuntimeSubagent } from "../runtime-interactions/protocol/runtime-interactions/v1/RuntimeSubagent.js";

export type PolicyValues = RuntimePolicyValues;

/**
 * Agent kinds the panel offers by default (owner 2026-12-08: agy must be available). When the
 * installed Herdr reports its kinds, only those of these are offered, and any kind Herdr
 * supports is accepted in a write; without that report these are the accepted set.
 */
export const KNOWN_KINDS = ["pi", "claude", "codex", "agy", "gemini", "opencode"];
const MAX_LIST = 64;
const MAX_TEXT = 200;

export interface PolicyInputs {
	generation: string;
	enabled: boolean;
	session: PolicyValues;
	defaults: PolicyValues;
	loadouts: RuntimePolicyLoadout[];
	subagents: RuntimeSubagent[];
	/** Kinds the installed Herdr supports; undefined when it could not be read. */
	installedKinds?: string[];
}

/** Kinds a write may allow: Herdr's own list when known, else the default set. */
export function acceptedKinds(installed: string[] | undefined): string[] {
	return installed?.length ? installed : KNOWN_KINDS;
}

/** Settings only: a subagent finishing must not make the reader's next write stale. */
export function revision(inputs: Omit<PolicyInputs, "subagents" | "generation" | "installedKinds">): number {
	const text = JSON.stringify([inputs.enabled, inputs.session, inputs.defaults, inputs.loadouts]);
	let hash = 0x811c9dc5;
	let high = 0;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
		high = (high * 31 + text.charCodeAt(i)) % 0x200000;
	}
	return high * 0x100000000 + hash;
}

const clip = (items: string[]) =>
	[...new Set(items.filter((item) => typeof item === "string" && item.length > 0).map((item) => item.slice(0, MAX_TEXT)))].slice(
		0,
		MAX_LIST
	);

export function project(inputs: PolicyInputs): RuntimePermissionPolicy {
	const values = (v: PolicyValues): PolicyValues => ({
		...v,
		allowedModels: clip(v.allowedModels),
		allowedKinds: clip(v.allowedKinds),
		maxSubagents: Math.max(0, Math.floor(v.maxSubagents)),
		confirmTimeoutMs: Math.max(0, Math.floor(v.confirmTimeoutMs)),
	});
	const session = values(inputs.session);
	return {
		cursor: { generation: inputs.generation, revision: revision(inputs) },
		...session,
		spawningEnabled: inputs.enabled,
		defaults: values(inputs.defaults),
		availableKinds: clip([
			...KNOWN_KINDS.filter((kind) => !inputs.installedKinds?.length || inputs.installedKinds.includes(kind)),
			...inputs.session.allowedKinds,
			...inputs.defaults.allowedKinds,
		]),
		loadouts: inputs.loadouts
			.slice(0, MAX_LIST)
			.map((loadout) => ({ ...loadout, name: loadout.name.slice(0, MAX_TEXT), models: clip(loadout.models) })),
		subagents: inputs.subagents.slice(0, MAX_LIST),
	};
}

const autonomy = (v: PolicyValues) =>
	v.allowMode === "auto" ? 2 : v.allowMode === "timeout" && v.autoDecision === "allow" ? 1 : 0;
/** Empty means any model the source offers. */
const widerModels = (before: string[], after: string[]) =>
	(after.length === 0 && before.length > 0) || (before.length > 0 && after.some((model) => !before.includes(model)));

/** What a change would give subagents beyond the current settings, as plain phrases. */
export function widenings(
	before: { enabled: boolean; values: PolicyValues },
	after: { enabled: boolean; values: PolicyValues }
): string[] {
	const out: string[] = [];
	if (!before.enabled && after.enabled) out.push("turn subagent spawning on");
	if (autonomy(after.values) > autonomy(before.values))
		out.push(after.values.allowMode === "auto" ? "start subagents without asking" : "start subagents when nobody answers");
	if (after.values.maxSubagents > before.values.maxSubagents)
		out.push(`allow ${after.values.maxSubagents} subagents at once (was ${before.values.maxSubagents})`);
	if (widerModels(before.values.allowedModels, after.values.allowedModels))
		out.push(after.values.allowedModels.length === 0 ? "allow any model" : "allow more models");
	const kinds = after.values.allowedKinds.filter((kind) => !before.values.allowedKinds.includes(kind));
	if (kinds.length > 0) out.push(`allow ${kinds.join(", ")}`);
	return out;
}

export type Applied =
	| { kind: "ok"; enabled: boolean; values: PolicyValues; close: string[] }
	| { kind: "rejected"; code: "invalid_request" };

/** Apply changes to a copy. Unknown loadouts, kinds or out-of-range numbers are invalid. */
export function applyChanges(
	enabled: boolean,
	values: PolicyValues,
	changes: RuntimePolicyChange[],
	loadouts: RuntimePolicyLoadout[],
	tracked: string[],
	kinds: string[] = KNOWN_KINDS
): Applied {
	const next: PolicyValues = { ...values, allowedModels: [...values.allowedModels], allowedKinds: [...values.allowedKinds] };
	let on = enabled;
	const close: string[] = [];
	for (const change of changes) {
		switch (change.setting) {
			case "allow_mode":
				next.allowMode = change.value;
				break;
			case "auto_decision":
				next.autoDecision = change.value;
				break;
			case "allowed_models":
				if (change.value.length > MAX_LIST) return { kind: "rejected", code: "invalid_request" };
				next.allowedModels = clip(change.value);
				break;
			case "allowed_kinds":
				if (change.value.some((kind) => !kinds.includes(kind))) return { kind: "rejected", code: "invalid_request" };
				next.allowedKinds = clip(change.value);
				break;
			case "max_subagents":
				if (!Number.isInteger(change.value) || change.value < 0 || change.value > 32)
					return { kind: "rejected", code: "invalid_request" };
				next.maxSubagents = change.value;
				break;
			case "confirm_timeout_ms":
				if (!Number.isInteger(change.value) || change.value < 0 || change.value > 3_600_000)
					return { kind: "rejected", code: "invalid_request" };
				next.confirmTimeoutMs = change.value;
				break;
			case "spawning_enabled":
				on = change.value;
				break;
			case "use_loadout": {
				const loadout = loadouts.find((each) => each.name === change.value);
				if (!loadout) return { kind: "rejected", code: "invalid_request" };
				next.allowedModels = clip(loadout.models);
				if (loadout.allowMode) next.allowMode = loadout.allowMode;
				break;
			}
			case "close_subagent":
				if (!tracked.includes(change.value)) return { kind: "rejected", code: "invalid_request" };
				close.push(change.value);
				break;
			default:
				return { kind: "rejected", code: "invalid_request" };
		}
	}
	return { kind: "ok", enabled: on, values: next, close };
}

export type ApplyOperation = PolicyApplyOperation;
