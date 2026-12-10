import { expect, test } from "bun:test";
import { type PendingAccessEvents, PendingAccessWaits, collectPendingAccess } from "../runtime-interactions/pending-access.js";
import { PROMPT_EXPIRED, type SshReach, sudoWithAccessWait } from "./index.js";

/** Reported 2026-11-22: a remote sudo hung on a locked SSH key and its prompts expired unseen. */
function harness(options: {
	host?: string;
	waitMs?: number;
	reach?: SshReach[];
	attempts: Array<"ok" | "expired" | "cancel" | "unavailable" | "timeout">;
	cached?: boolean;
	stopAfterPauses?: number;
}) {
	const handlers = new Map<string, Array<(value: unknown) => void>>();
	const events: PendingAccessEvents = {
		emit: (event, value) => {
			for (const handler of handlers.get(event) ?? []) handler(value);
		},
		on: (event, handler) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
	};
	let clock = 1_000_000;
	let pauses = 0;
	const reach = [...(options.reach ?? [])];
	const attempts = [...options.attempts];
	const seen: string[] = [];
	const published = () =>
		(collectPendingAccess(events)?.items ?? [])
			.map((item) => `${item.subject}: ${item.steps.map((step) => `${step.area}=${step.state}`).join(",")}`)
			.join(" | ");
	const run = sudoWithAccessWait({
		host: options.host,
		reason: "Restart the service",
		waitMs: options.waitMs ?? 600_000,
		waits: new PendingAccessWaits(events),
		now: () => clock,
		stopped: () => options.stopAfterPauses !== undefined && pauses >= options.stopAfterPauses,
		pause: async (ms) => {
			seen.push(`pause ${ms} [${published()}]`);
			pauses += 1;
			clock += ms;
		},
		cached: () => options.cached === true,
		...(options.host
			? {
					reach: async () => {
						const next = reach.shift() ?? "ok";
						seen.push(`reach ${next}`);
						return next;
					},
				}
			: {}),
		attempt: async () => {
			const next = attempts.shift() ?? "ok";
			seen.push(`attempt ${next} [${published()}]`);
			if (next === "expired") throw new Error(PROMPT_EXPIRED);
			if (next === "cancel") throw new Error("Human authorization cancelled.");
			if (next === "unavailable") return { error: "no presenter", code: "prompt_unavailable" };
			if (next === "timeout") return { error: "local prompt timed out", code: "prompt_timeout", timedOut: true };
			return {
				stdout: "",
				stderr: "",
				omittedStdoutChars: 0,
				omittedStderrChars: 0,
				exitCode: 0,
				authFailed: false,
				cancelled: false,
				timedOut: false,
			};
		},
	});
	return {
		run,
		seen,
		published,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

test("a remote sudo waits for the SSH key, then for the password, and says so in order", async () => {
	const h = harness({ host: "build-box", reach: ["auth", "auth", "ok", "ok"], attempts: ["expired", "ok"] });
	const outcome = await h.run;
	expect("error" in outcome).toBe(false);
	expect(h.seen).toEqual([
		"reach auth",
		"pause 5000 [sudo on build-box: keys=waiting,sudo=waiting]",
		"reach auth",
		"pause 5000 [sudo on build-box: keys=waiting,sudo=waiting]",
		"reach ok",
		// The key step is done before anyone is asked for the sudo password.
		"attempt expired [sudo on build-box: keys=done,sudo=waiting]",
		"pause 2000 [sudo on build-box: keys=done,sudo=waiting]",
		"reach ok",
		"attempt ok [sudo on build-box: keys=done,sudo=waiting]",
	]);
	// Once the tool call has what it needs, nothing is pending any more.
	expect(h.published()).toBe("");
});

test("a local prompt nobody answered, or that could not be shown, is offered again", async () => {
	const h = harness({ attempts: ["expired", "unavailable", "timeout", "ok"] });
	const outcome = await h.run;
	expect("error" in outcome).toBe(false);
	expect(h.seen.filter((line) => line.startsWith("attempt")).length).toBe(4);
	expect(h.seen[0]).toBe("attempt expired [sudo on this computer: sudo=waiting]");
	expect(h.published()).toBe("");
});

test("the wait is bounded and its end is reported as unanswered, never as a refusal", async () => {
	const key = harness({ host: "build-box", waitMs: 12_000, reach: ["auth", "auth", "auth", "auth"], attempts: [] });
	const locked = await key.run;
	expect(locked).toMatchObject({ code: "ssh_auth", timedOut: true });
	expect("error" in locked && locked.error).toContain("No sudo password was requested or sent.");
	expect(key.seen.some((line) => line.startsWith("attempt"))).toBe(false);
	expect(key.published()).toBe("");

	const prompt = harness({ waitMs: 5000, attempts: ["expired", "expired", "expired", "expired"] });
	const unanswered = await prompt.run;
	expect(unanswered).toMatchObject({ code: "prompt_timeout", timedOut: true });
	expect("error" in unanswered && unanswered.error).toContain("Nobody declined.");
	expect("cancelled" in unanswered && unanswered.cancelled).toBeFalsy();
});

test("a human cancel, an abort and any other ssh failure end it at once", async () => {
	const cancel = harness({ attempts: ["cancel", "ok"] });
	expect(await cancel.run).toMatchObject({ code: "cancelled", cancelled: true });
	expect(cancel.seen).toHaveLength(1);

	const aborted = harness({ host: "build-box", reach: ["auth", "ok"], attempts: ["ok"], stopAfterPauses: 1 });
	expect(await aborted.run).toMatchObject({ code: "aborted", cancelled: true });
	expect(aborted.seen.some((line) => line.startsWith("attempt"))).toBe(false);

	for (const reach of ["host_key", "unreachable", "failed"] as const) {
		const h = harness({ host: "build-box", reach: [reach], attempts: ["ok"] });
		expect(await h.run).toMatchObject({ code: `ssh_${reach}` });
		expect(h.seen).toEqual([`reach ${reach}`]);
	}
});

test("no human is needed with a cached password, and waiting can be switched off", async () => {
	const cached = harness({ host: "build-box", cached: true, attempts: ["ok"] });
	await cached.run;
	// Neither a pre-check nor a published wait: the command just runs.
	expect(cached.seen).toEqual(["attempt ok []"]);

	const off = harness({ waitMs: 0, attempts: ["expired", "ok"] });
	expect(await off.run).toMatchObject({ code: "prompt_timeout", timedOut: true });
	expect(off.seen).toEqual(["attempt expired []"]);
	const locked = harness({ host: "build-box", waitMs: 0, reach: ["auth"], attempts: ["ok"] });
	expect(await locked.run).toMatchObject({ code: "ssh_auth" });
	expect(locked.seen).toEqual(["reach auth"]);
});
