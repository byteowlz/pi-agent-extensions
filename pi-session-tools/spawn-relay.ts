/**
 * Subagent spawn approval as a protected choice (owner 2026-12-06, oqto-mobile trx-s8k6).
 *
 * The approval used to be a terminal-only modal, so a phone or any other client holding
 * input could neither see nor answer it, and nothing told the reader it was waiting.
 * As a protected choice it goes through the pi-tui-rpc broker: the client that holds input
 * answers it, the bridge lists it in `get_state.pendingPrompts`, and the terminal keeps its
 * full modal (countdown, model picker) as the local presenter.
 *
 * Decision rules are unchanged: only an explicit allow spawns; a cancel, an unavailable
 * presenter or an abort denies; the configured wait ends in `onTimeoutAllow`. A protected
 * prompt lives at most 120 s, so a longer (or unbounded) wait asks again in rounds.
 */
import { PrivateUiFlow, privatePromptText } from "../runtime-interactions/private-ui-flow.js";
import type { PrivateUiEvents } from "../runtime-interactions/private-ui.js";

export type SpawnDecision = { ok: boolean; model?: string };

/** The protected prompt contract's longest presentation. */
export const MAX_APPROVAL_ROUND_MS = 120_000;
const MAX_MESSAGE = 2000;

export interface SpawnRelayOptions {
	events: PrivateUiEvents | undefined;
	signal: AbortSignal;
	/** Spawn detail (tab, kind, model, cwd, task excerpt). Control characters are removed. */
	detail: string;
	/** Bounded wait in ms; null waits until answered or aborted. */
	waitMs: number | null;
	onTimeoutAllow: boolean;
	/** The terminal modal for this round; `remainingMs` is the whole wait left (null: unbounded). */
	local: (signal: AbortSignal, remainingMs: number | null) => Promise<SpawnDecision>;
	now?: () => number;
	/** Tests only: a shorter round than the contract maximum. */
	maxRoundMs?: number;
}

export async function relaySpawnApproval(options: SpawnRelayOptions): Promise<SpawnDecision> {
	const now = options.now ?? Date.now;
	const deadline = options.waitMs === null ? null : now() + options.waitMs;
	const message = privatePromptText(options.detail).slice(0, MAX_MESSAGE) || "Spawn a subagent";
	const maxRound = Math.min(MAX_APPROVAL_ROUND_MS, options.maxRoundMs ?? MAX_APPROVAL_ROUND_MS);
	for (;;) {
		if (options.signal.aborted) return { ok: false };
		const remaining = deadline === null ? null : deadline - now();
		if (remaining !== null && remaining <= 0) return { ok: options.onTimeoutAllow };
		// A little past the wait, so the terminal modal settles its own countdown (and auto
		// decision) before this round expires.
		const roundMs = Math.max(1, Math.min(maxRound, remaining === null ? maxRound : remaining + 500));
		const decision = await askOnce(options, message, roundMs, remaining);
		if (decision !== "expired") return decision;
	}
}

/** One protected round: a decision, or "expired" when nobody answered in time. */
async function askOnce(
	options: SpawnRelayOptions,
	message: string,
	roundMs: number,
	remaining: number | null
): Promise<SpawnDecision | "expired"> {
	let local: SpawnDecision | undefined;
	const flow = new PrivateUiFlow(options.events, options.signal);
	try {
		const answer = await flow.ask(
			{
				kind: "choice",
				title: "Spawn subagent?",
				message,
				timeoutMs: roundMs,
				options: [
					{ id: "allow", label: "Allow this subagent" },
					{ id: "deny", label: "Deny" },
				],
			},
			async (signal) => {
				local = await options.local(signal, remaining);
				return { kind: "choice", id: local.ok ? "allow" : "deny" };
			}
		);
		if (answer.kind !== "choice" || answer.id !== "allow") return { ok: false };
		// The model can only be changed in the terminal modal; a remote allow keeps it.
		return local?.ok && local.model ? { ok: true, model: local.model } : { ok: true };
	} catch (error) {
		const expired = !options.signal.aborted && error instanceof Error && error.message.includes("expired");
		return expired ? "expired" : { ok: false };
	} finally {
		flow.close();
	}
}
