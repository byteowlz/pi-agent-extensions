import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { continuationStatus, pendingWake } from "./continuation.js";
import { createLaunchDelegation } from "./delegation.js";

const parent = "11111111-1111-4111-8111-111111111111";
const childId = "22222222-2222-4222-8222-222222222222";
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "continuation-"));
	roots.push(root);
	mkdirSync(join(root, "schedule", "wakes"), { recursive: true });
	mkdirSync(join(root, "subagent-state"));
	const child = { kind: "pi", delegation: createLaunchDelegation(parent, childId, Date.now()), awaitingContinuation: false };
	const wakeFile = join(root, "schedule", "wakes", `${childId}.json`);
	const stateFile = join(root, "subagent-state", `${childId}.json`);
	const status = (raw = "done") => continuationStatus(raw, child, parent, { state: root, wakes: root });
	const work = (phase: string) =>
		writeFileSync(
			stateFile,
			JSON.stringify({
				sessionId: childId,
				work: {
					version: 1,
					sessionId: childId,
					instance: parent,
					pid: process.pid,
					phase,
				},
			})
		);
	return { root, child, wakeFile, stateFile, status, work };
}

test("absent scheduler is compatible; empty and overdue stores are distinguished", () => {
	const f = fixture();
	expect(f.status()).toBe("done");
	writeFileSync(f.wakeFile, JSON.stringify({ version: 1, wakes: [] }));
	expect(pendingWake(childId, f.root)).toBe(false);
	writeFileSync(
		f.wakeFile,
		JSON.stringify({ version: 1, wakes: [{ id: "sleep-1", durationMs: 1000, note: "fixture", fireAt: "2000-01-01T00:00:00Z" }] })
	);
	expect(f.status()).toBe("waiting");
	expect(f.child.awaitingContinuation).toBe(true);
});

test("invalid metadata, unsafe symlinks and dead producers never authorize completion", () => {
	const f = fixture();
	writeFileSync(f.wakeFile, "{");
	expect(f.status()).toBe("unknown");
	rmSync(f.wakeFile);
	const target = join(f.root, "fixture.json");
	writeFileSync(target, JSON.stringify({ version: 1, wakes: [] }));
	symlinkSync(target, f.wakeFile);
	expect(f.status()).toBe("unknown");
	rmSync(f.wakeFile);
	writeFileSync(f.stateFile, JSON.stringify({ sessionId: childId, work: { version: 99 } }));
	expect(f.status()).toBe("unknown");
	f.work("settled");
	const raw = {
		sessionId: childId,
		work: { version: 1, sessionId: childId, instance: parent, pid: 2147483647, phase: "settled" },
	};
	writeFileSync(f.stateFile, JSON.stringify(raw));
	expect(f.status()).toBe("unknown");
});

test("wake removal cannot finish a child; its own settled snapshot or observed resumed run can", () => {
	const f = fixture();
	f.work("waiting");
	expect(f.status()).toBe("waiting");
	rmSync(f.stateFile);
	expect(f.status()).toBe("waiting");
	expect(f.status("working")).toBe("working");
	expect(f.status()).toBe("done");
	f.work("waiting");
	expect(f.status()).toBe("waiting");
	f.work("working");
	expect(f.status()).toBe("working");
	f.work("settled");
	expect(f.status()).toBe("done");
	f.work("stopped");
	expect(f.status()).toBe("unknown");
});

test("only exact launch receipts select child state; no name/cwd inference or cross-parent reads", () => {
	const f = fixture();
	f.work("waiting");
	const settings = { state: f.root, wakes: f.root };
	expect(continuationStatus("done", { kind: "claude", delegation: f.child.delegation }, parent, settings)).toBe("done");
	expect(continuationStatus("done", { kind: "pi" }, parent, settings)).toBe("done");
	expect(continuationStatus("done", f.child, childId, settings)).toBe("done");
	expect(pendingWake("../../invalid", f.root)).toBeUndefined();
});
