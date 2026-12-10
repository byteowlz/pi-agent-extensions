import { expect, test } from "bun:test";
import {
	ACCESS_TTL_SECONDS,
	APPROVAL_TIMEOUT_SECONDS,
	SSHApprovalError,
	bindDialogAbort,
	findExistingGrant,
	sshAccessError,
	withApprovalDeadline,
} from "./access-request.js";

test("a settled or disposed dialog ignores later aborts and stale input", () => {
	const controller = new AbortController();
	const values: (string | undefined)[] = [];
	const dialog = bindDialogAbort<string | undefined>(controller.signal, (value) => values.push(value), undefined);
	dialog.finish("submitted");
	controller.abort();
	dialog.finish("late");
	expect(values).toEqual(["submitted"]);
	const disposed = bindDialogAbort<string | undefined>(undefined, (value) => values.push(value), undefined);
	disposed.dispose();
	disposed.finish("late");
	expect(values).toEqual(["submitted"]);
});

test("public errors preserve expiry but redact arbitrary UI/child failures", () => {
	const expiry = new SSHApprovalError("expired");
	expect(sshAccessError(expiry)).toBe(expiry);
	expect(sshAccessError(new Error("private-fixture-marker")).message).not.toContain("private-fixture-marker");
});

test("approval and access defaults are independently bounded", () => {
	expect(APPROVAL_TIMEOUT_SECONDS).toBe(120);
	expect(ACCESS_TTL_SECONDS).toBe(900);
});

for (const cancellation of [false, true]) {
	test(`late approval cannot continue after ${cancellation ? "cancellation" : "timeout"}`, async () => {
		const controller = new AbortController();
		let resolve!: () => void;
		const dialog = new Promise<void>((done) => {
			resolve = done;
		});
		let loaded = false;
		const request = withApprovalDeadline(0.01, controller.signal, async (check) => {
			await dialog;
			check();
			loaded = true;
		});
		if (cancellation) controller.abort();
		await expect(request).rejects.toThrow();
		resolve();
		await new Promise((done) => setTimeout(done, 5));
		expect(loaded).toBe(false);
	});
}

for (const cancelled of [false, true]) {
	test(`deadline closes pending UI on ${cancelled ? "cancellation" : "expiry"}`, async () => {
		const controller = new AbortController();
		let closed = false;
		let resolve!: () => void;
		const request = withApprovalDeadline(0.03, controller.signal, async (check, dialogSignal) => {
			await new Promise<void>((done) => {
				resolve = done;
				dialogSignal?.addEventListener(
					"abort",
					() => {
						closed = true;
						done();
					},
					{ once: true }
				);
			});
			check();
		});
		await new Promise<void>((done) => queueMicrotask(done));
		if (cancelled) controller.abort();
		try {
			await expect(request).rejects.toThrow(cancelled ? "cancelled" : "expired");
			expect(closed).toBe(true);
		} finally {
			resolve();
		}
	});
}

test("cancellation before the queued work starts never mounts UI", async () => {
	const controller = new AbortController();
	let started = false;
	const request = withApprovalDeadline(1, controller.signal, async () => {
		started = true;
	});
	controller.abort();
	await expect(request).rejects.toThrow("cancelled");
	expect(started).toBe(false);
});

test("already cancelled request never starts", async () => {
	const controller = new AbortController();
	controller.abort();
	let started = false;
	await expect(
		withApprovalDeadline(1, controller.signal, async () => {
			started = true;
		})
	).rejects.toThrow();
	expect(started).toBe(false);
});

test("existing live grant is reused; expired, unloaded or other keys are not", () => {
	const now = 1_000_000;
	const keys = [
		{ keyPath: "/k/a", fingerprint: "SHA256:a", expiresAt: now + 5000 },
		{ keyPath: "/k/b", fingerprint: "SHA256:b", expiresAt: now - 1 },
		{ keyPath: "/k/c", fingerprint: "SHA256:c" },
	];
	const held = new Set(["SHA256:a", "SHA256:b"]);
	expect(findExistingGrant(keys, held, "/k/a", now)?.keyPath).toBe("/k/a");
	expect(findExistingGrant(keys, held, "/k/b", now)).toBeUndefined(); // expired
	expect(findExistingGrant(keys, held, "/k/c", now)).toBeUndefined(); // no longer in agent
	expect(findExistingGrant(keys, held, "/k/x", now)).toBeUndefined();
	expect(findExistingGrant(keys, held, undefined, now)?.keyPath).toBe("/k/a");
});
