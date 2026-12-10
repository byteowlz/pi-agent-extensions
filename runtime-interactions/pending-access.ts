/**
 * Pending access: a tool call that waits for the human says what it needs.
 *
 * Owner 2026-11-22, after a remote sudo hung on a locked SSH key and its prompts
 * expired unseen: one typed request instead of separate short-lived popups,
 * visible on every client. This module is the source side of the canonical
 * `PendingAccessList` contract (oqto-protocol access_management).
 *
 * It carries metadata only: a subject, the agent's reason and ordered steps by
 * access area. It is not a prompt, an approval or a grant, and no value or command
 * line can be put on it. Extensions do not share module state, so waits are
 * collected over the Pi event bus: each extension keeps its own `PendingAccessWaits`
 * and adds its items when the bridge asks.
 */

import { randomUUID } from "node:crypto";
import { Ajv } from "ajv";
import type { PendingAccess } from "./protocol/access-management/v1/PendingAccess.js";
import type { PendingAccessList } from "./protocol/access-management/v1/PendingAccessList.js";
import type { PendingAccessStep } from "./protocol/access-management/v1/PendingAccessStep.js";
import pendingSchema from "./protocol/access-management/v1/pending.schema.json" with { type: "json" };

export type { PendingAccess, PendingAccessList, PendingAccessStep };

export const PENDING_ACCESS_EVENT = "oqto:pending-access/v1";
export const MAX_PENDING_ACCESS = 16;
export const MAX_PENDING_ACCESS_STEPS = 4;
export const MAX_PENDING_ACCESS_WAIT_MS = 3_600_000;

/** Handlers push their current waits into `items`; the collector validates the whole. */
export interface PendingAccessCollector {
	items: unknown[];
}
export interface PendingAccessEvents {
	emit(event: string, value: unknown): void;
	on?(event: string, handler: (value: unknown) => void): unknown;
}

const ajv = new Ajv({ strict: false, allErrors: false });
for (const [format, maximum] of Object.entries({
	uint8: 255,
	uint16: 65535,
	uint32: 4294967295,
	uint64: Number.MAX_SAFE_INTEGER,
})) {
	ajv.addFormat(format, {
		type: "number",
		validate: (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= maximum,
	});
}
const listShape = ajv.compile<PendingAccessList>(pendingSchema);
const plain = (value: string, max: number, empty = false) =>
	(empty || value.length > 0) && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);

function validItem(item: PendingAccess): boolean {
	if (!plain(item.subject, 200) || !plain(item.reason, 300, true)) return false;
	if (item.steps.length < 1 || item.steps.length > MAX_PENDING_ACCESS_STEPS) return false;
	if (item.expires_at_ms <= item.created_at_ms || item.expires_at_ms - item.created_at_ms > MAX_PENDING_ACCESS_WAIT_MS)
		return false;
	let waiting = false;
	for (const step of item.steps) {
		// Ordered: once a step is waiting, nothing after it can be done.
		if (waiting && step.state === "done") return false;
		if (step.state === "waiting") waiting = true;
		if (step.area === "machines" || !plain(step.label, 200)) return false;
	}
	return waiting;
}

/** Generated canonical shape plus the same bounded semantics as Rust. */
export function validPendingAccessList(value: unknown): value is PendingAccessList {
	if (!listShape(value)) return false;
	if (value.items.length > MAX_PENDING_ACCESS) return false;
	return value.items.every(validItem) && new Set(value.items.map((item) => item.id)).size === value.items.length;
}

/**
 * What the bridge reports in `get_state.pendingAccess`. Undefined when nothing
 * waits or when any collected item is not exactly valid: unknown, never partial.
 */
export function collectPendingAccess(events: PendingAccessEvents | undefined): PendingAccessList | undefined {
	if (!events) return undefined;
	const collector: PendingAccessCollector = { items: [] };
	try {
		events.emit(PENDING_ACCESS_EVENT, collector);
	} catch {
		return undefined;
	}
	if (collector.items.length === 0) return undefined;
	const list = { version: 1, items: collector.items };
	return validPendingAccessList(list) ? structuredClone(list) : undefined;
}

const text = (value: string, max: number) =>
	value
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max)
		.replace(/[\uD800-\uDBFF]$/, "");

export interface PendingAccessHandle {
	readonly id: string;
	/** Mark a step satisfied. Steps complete in order; a later one is ignored until then. */
	done(index: number): void;
	/** The tool call stopped waiting (answered, cancelled, expired). Idempotent. */
	close(): void;
}

/** One extension's waiting tool calls, offered to the bridge on request. */
export class PendingAccessWaits {
	private items = new Map<string, PendingAccess>();

	constructor(events: PendingAccessEvents | undefined) {
		events?.on?.(PENDING_ACCESS_EVENT, (value) => {
			if (!value || typeof value !== "object" || !Array.isArray((value as PendingAccessCollector).items)) return;
			const now = Date.now();
			for (const item of this.items.values())
				if (item.expires_at_ms > now) (value as PendingAccessCollector).items.push(structuredClone(item));
		});
	}

	/** Presentation text is cleaned and bounded here; never pass a command line or a value. */
	open(request: {
		subject: string;
		reason?: string;
		steps: Array<{ area: PendingAccessStep["area"]; label: string; done?: boolean }>;
		waitMs: number;
	}): PendingAccessHandle {
		const id = `wait:${randomUUID()}`;
		const created = Date.now();
		const item: PendingAccess = {
			id,
			subject: text(request.subject, 200) || "Access",
			reason: text(request.reason ?? "", 300),
			steps: request.steps.slice(0, MAX_PENDING_ACCESS_STEPS).map((step) => ({
				area: step.area,
				label: text(step.label, 200) || "Access",
				state: step.done ? "done" : "waiting",
			})),
			created_at_ms: created,
			expires_at_ms: created + Math.max(1, Math.min(Math.floor(request.waitMs), MAX_PENDING_ACCESS_WAIT_MS)),
		};
		// Only an exactly valid item is ever offered; the caller's wait itself is unaffected.
		if (validPendingAccessList({ version: 1, items: [item] })) this.items.set(id, item);
		return {
			id,
			done: (index) => {
				const current = this.items.get(id);
				const step = current?.steps[index];
				if (!current || !step || current.steps.slice(0, index).some((prior) => prior.state !== "done")) return;
				step.state = "done";
				// Nothing left to wait for is not a pending item.
				if (current.steps.every((each) => each.state === "done")) this.items.delete(id);
			},
			close: () => {
				this.items.delete(id);
			},
		};
	}
}
