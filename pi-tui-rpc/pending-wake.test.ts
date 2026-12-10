import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingWakeState } from "./pending-wake.js";

function root() {
	const dir = mkdtempSync(join(tmpdir(), "pending-wake-"));
	mkdirSync(join(dir, "schedule", "wakes"), { recursive: true });
	return dir;
}
function store(dir: string, session: string, value: unknown) {
	writeFileSync(join(dir, "schedule", "wakes", `${session}.json`), typeof value === "string" ? value : JSON.stringify(value));
}
const wake = (id: string, fireAt: string, note = "") => ({
	id,
	note,
	durationMs: 60_000,
	createdAt: "2026-11-22T09:00:00.000Z",
	fireAt,
});

test("the earliest pending wake is reported with its count and one-line note", () => {
	const dir = root();
	store(dir, "session-a", {
		version: 1,
		wakes: [
			wake("sleep-2", "2026-11-22T10:30:00.000Z", "later"),
			wake("sleep-1", "2026-11-22T10:01:00.000Z", "check the\n  build"),
		],
	});
	expect(pendingWakeState("session-a", dir)).toEqual({
		count: 2,
		nextFireAt: "2026-11-22T10:01:00.000Z",
		note: "check the build",
	});
});

test("no store, an empty store and a note-less wake are not invented into text", () => {
	const dir = root();
	expect(pendingWakeState("session-a", dir)).toBeUndefined();
	store(dir, "session-a", { version: 1, wakes: [] });
	expect(pendingWakeState("session-a", dir)).toBeUndefined();
	store(dir, "session-a", { version: 1, wakes: [wake("sleep-1", "2026-11-22T10:01:00+01:00")] });
	expect(pendingWakeState("session-a", dir)).toEqual({ count: 1, nextFireAt: "2026-11-22T09:01:00.000Z" });
});

test("malformed, foreign-version, oversized and symlinked stores report nothing", () => {
	const dir = root();
	for (const value of [
		"not json",
		{ version: 2, wakes: [wake("sleep-1", "2026-11-22T10:01:00.000Z")] },
		{ version: 1, wakes: [{ id: "sleep-1", fireAt: "tomorrow" }] },
		{ version: 1, wakes: [wake("sleep-1", "2026-11-22T10:01:00.000Z"), null] },
		{ version: 1, wakes: "many" },
	]) {
		store(dir, "session-a", value);
		expect(pendingWakeState("session-a", dir)).toBeUndefined();
	}
	store(dir, "big", { version: 1, wakes: [wake("sleep-1", "2026-11-22T10:01:00.000Z", "x".repeat(300_000))] });
	expect(pendingWakeState("big", dir)).toBeUndefined();
	store(dir, "real", { version: 1, wakes: [wake("sleep-1", "2026-11-22T10:01:00.000Z")] });
	symlinkSync(join(dir, "schedule", "wakes", "real.json"), join(dir, "schedule", "wakes", "alias.json"));
	expect(pendingWakeState("alias", dir)).toBeUndefined();
	expect(pendingWakeState("real", dir)?.count).toBe(1);
});

test("session ids cannot leave the wake directory and long notes are bounded", () => {
	const dir = root();
	store(dir, "session-a", { version: 1, wakes: [wake("sleep-1", "2026-11-22T10:01:00.000Z", "n".repeat(500))] });
	expect(pendingWakeState("../wakes/session-a", dir)).toBeUndefined();
	expect(pendingWakeState("", dir)).toBeUndefined();
	expect(pendingWakeState(undefined, dir)).toBeUndefined();
	expect(pendingWakeState("session-a", dir)?.note).toHaveLength(280);
});
