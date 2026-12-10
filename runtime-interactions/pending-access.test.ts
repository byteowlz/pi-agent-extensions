import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	PENDING_ACCESS_EVENT,
	type PendingAccessCollector,
	type PendingAccessEvents,
	PendingAccessWaits,
	collectPendingAccess,
	validPendingAccessList,
} from "./pending-access.js";

function bus(): PendingAccessEvents {
	const handlers = new Map<string, Array<(value: unknown) => void>>();
	return {
		emit: (event, value) => {
			for (const handler of handlers.get(event) ?? []) handler(value);
		},
		on: (event, handler) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
	};
}

test("matches every canonical positive and negative pending-access case", () => {
	const corpus = JSON.parse(readFileSync(join(import.meta.dir, "protocol/access-management/v1/fixtures.json"), "utf8"));
	expect(corpus.pending.length).toBeGreaterThan(10);
	for (const item of corpus.pending) expect([item.value, validPendingAccessList(item.value)]).toEqual([item.value, item.valid]);
});

test("waiting tool calls of several extensions are offered as one ordered, value-free list", () => {
	const events = bus();
	expect(collectPendingAccess(events)).toBeUndefined();
	const sudo = new PendingAccessWaits(events);
	const keys = new PendingAccessWaits(events);
	const remote = sudo.open({
		subject: "sudo on build-box",
		reason: "Restart\nthe service",
		steps: [
			{ area: "keys", label: "SSH key for build-box" },
			{ area: "sudo", label: "sudo password for build-box" },
		],
		waitMs: 600_000,
	});
	const key = keys.open({ subject: "SSH access", steps: [{ area: "keys", label: "work key" }], waitMs: 60_000 });
	const list = collectPendingAccess(events);
	expect(validPendingAccessList(list)).toBe(true);
	expect(list?.items.map((item) => [item.subject, item.reason, item.steps.map((step) => step.state)])).toEqual([
		["sudo on build-box", "Restart the service", ["waiting", "waiting"]],
		["SSH access", "", ["waiting"]],
	]);
	expect(new Set(list?.items.map((item) => item.id)).size).toBe(2);
	// Steps complete in order; a later one cannot be done first.
	remote.done(1);
	expect(collectPendingAccess(events)?.items[0].steps.map((step) => step.state)).toEqual(["waiting", "waiting"]);
	remote.done(0);
	expect(collectPendingAccess(events)?.items[0].steps.map((step) => step.state)).toEqual(["done", "waiting"]);
	// What a client received is a copy; changing it changes nothing at the source.
	const copy = collectPendingAccess(events);
	if (copy) copy.items[0].subject = "tampered";
	expect(collectPendingAccess(events)?.items[0].subject).toBe("sudo on build-box");
	// Nothing left to wait for, or a closed wait, is no longer pending.
	remote.done(1);
	expect(collectPendingAccess(events)?.items.map((item) => item.subject)).toEqual(["SSH access"]);
	key.close();
	key.close();
	expect(collectPendingAccess(events)).toBeUndefined();
});

test("text is bounded, waits are capped, and one invalid item makes the whole list unknown", () => {
	const events = bus();
	const waits = new PendingAccessWaits(events);
	waits.open({
		subject: `sudo on ${"h".repeat(500)}`,
		reason: "r".repeat(900),
		steps: [{ area: "sudo", label: "l".repeat(900) }],
		waitMs: 9e9,
	});
	const item = collectPendingAccess(events)?.items[0];
	expect(item?.subject.length).toBe(200);
	expect(item?.reason.length).toBe(300);
	expect(item?.steps[0].label.length).toBe(200);
	expect((item?.expires_at_ms ?? 0) - (item?.created_at_ms ?? 0)).toBe(3_600_000);
	// A read-only area or an already expired wait is never offered.
	waits.open({ subject: "x", steps: [{ area: "machines", label: "host" }], waitMs: 1000 });
	expect(collectPendingAccess(events)?.items).toHaveLength(1);
	// Another handler that offers something off-contract makes the list unknown, not partial.
	events.on?.(PENDING_ACCESS_EVENT, (value) => {
		(value as PendingAccessCollector).items.push({ id: "x", subject: "sudo", password: "synthetic-canary" });
	});
	expect(collectPendingAccess(events)).toBeUndefined();
	expect(collectPendingAccess(undefined)).toBeUndefined();
});

test("an expired wait is not offered even if its tool call has not closed it yet", async () => {
	const events = bus();
	const waits = new PendingAccessWaits(events);
	waits.open({ subject: "sudo", steps: [{ area: "sudo", label: "sudo password" }], waitMs: 5 });
	expect(collectPendingAccess(events)?.items).toHaveLength(1);
	await Bun.sleep(20);
	expect(collectPendingAccess(events)).toBeUndefined();
});
