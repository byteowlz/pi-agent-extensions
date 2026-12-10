import { expect, test } from "bun:test";
import { planRecovery, resetTime } from "./policy.js";
const now = Date.parse("2026-11-10T10:00:00Z");
const policy = { thinkingLevel: true, imageInput: true, timedRecovery: true, maxWaitMs: 86_400_000 };
const plan = (error: string) => planRecovery(error, "minimal", policy, now);

test("reasoning changes must be explicitly supported; preserve reasoning rather than inventing off", () => {
	expect(
		plan("400 Unsupported value: 'minimal' is not supported. Supported values are: 'none', 'low', 'medium', 'high', and 'xhigh'.")
	).toEqual({ kind: "thinking", level: "low" });
	expect(plan("reasoning_effort must be low, high, xhigh, max, or an integer within [1, 100]")).toEqual({
		kind: "thinking",
		level: "low",
	});
	expect(plan("Unsupported value: 'minimal' is not supported. Supported values are: 'turbo'.").kind).toBe("stop");
	expect(
		planRecovery("Unsupported value: 'minimal' is not supported. Supported values are: 'low'.", "high", policy, now).kind
	).toBe("stop");
	expect(plan("This model does not support reasoning")).toEqual({ kind: "thinking", level: "off" });
	expect(planRecovery("This model does not support reasoning", "off", policy, now).kind).toBe("stop");
});
test("quota waits use evidenced reset times, never guessed short retries", () => {
	expect(plan("Usage limit reached. Please try again in 3600 seconds.")).toEqual({
		kind: "wait",
		due: now + 3_601_000,
		reason: "quota",
	});
	expect(plan("You've hit your session limit · resets 12:40pm (Europe/Berlin)")).toEqual({
		kind: "wait",
		due: Date.parse("2026-11-10T11:40:01Z"),
		reason: "quota",
	});
	for (const text of [
		"Usage limit reached",
		"Usage limit resets at 2026-11-10 12:00:00",
		"Usage limit resets at 2026-11-09T12:00:00Z",
		"Usage limit retry in 48 hours",
		"Usage limit retry in 1 hour and 30 minutes",
	])
		expect(plan(text).kind).toBe("stop");
	expect(resetTime('usage_limit_reached {"resets_at":1794308400}', now)).toBe(1794308400000);
});
test("conflicting, invalid or unrelated timestamps cannot authorize a wait", () => {
	for (const error of [
		"Usage limit retry in 60 seconds; resets at 2026-11-10T12:00:00Z",
		"Usage limit resets at 2026-02-30T12:00:00Z",
		"Usage limit, reset unknown; created at 2026-11-10T12:00:00Z",
		"429 Rate limit. Retry-After: invalid",
	])
		expect(plan(error).kind).toBe("stop");
	expect(plan("429 Rate limit. Retry-After: 30")).toEqual({ kind: "wait", reason: "transient", due: now + 31_000 });
});

test("DST-invalid and repeated clocks are not silently guessed", () => {
	expect(resetTime("resets 2:30am (Europe/Berlin)", Date.parse("2026-10-25T00:00:00Z"))).toBeUndefined();
	expect(resetTime("resets 2:30am (Europe/Berlin)", Date.parse("2026-03-29T00:00:00Z"))).toBeUndefined();
	expect(resetTime("resets 2:30pm (Unknown/Place)", now)).toBeUndefined();
});
test("transients have bounded backoff, and dangerous/unknown/cancelled errors stop", () => {
	expect(plan("Connection error.")).toEqual({ kind: "wait", due: now + 11_000, reason: "transient" });
	expect(planRecovery("Connection error.", "low", policy, now, 2)).toEqual({
		kind: "wait",
		due: now + 41_000,
		reason: "transient",
	});
	for (const text of [
		"401 Unauthorized",
		"Prompt is too long",
		"This operation was aborted",
		"terminated",
		"safety refusal",
		"Provider returned error",
	])
		expect(plan(text).kind).toBe("stop");
	expect(planRecovery("Connection error.", "low", { ...policy, timedRecovery: false }, now).kind).toBe("stop");
});
