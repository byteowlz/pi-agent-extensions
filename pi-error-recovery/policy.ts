import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

const LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const normalizeLevel = (value: string): ThinkingLevel | undefined =>
	value === "none" ? "off" : LEVELS.find((level) => level === value);
export type RecoveryPlan =
	| { kind: "thinking"; level: ThinkingLevel }
	| { kind: "image" }
	| { kind: "wait"; due: number; reason: "quota" | "transient" }
	| { kind: "stop"; reason: string };
export interface RecoveryPolicy {
	thinkingLevel: boolean;
	imageInput: boolean;
	timedRecovery: boolean;
	maxWaitMs: number;
}

function thinkingPlan(error: string, current: ThinkingLevel): RecoveryPlan | undefined {
	const list = error.match(/supported values are:([^\n]+)/i) ?? error.match(/reasoning_effort must be ([^\n]+)/i);
	if (list) {
		const quotedCurrent = error.match(/['"`](\w+)['"`].*?is not supported/i)?.[1];
		const explicit = /reasoning|thinking|effort/i.test(error);
		const valueWords = (list[1].toLowerCase().match(/\b\w+\b/g) ?? []).filter((word) => word !== "and");
		if (!explicit && (!quotedCurrent || !normalizeLevel(quotedCurrent) || valueWords.some((word) => !normalizeLevel(word))))
			return;
		if (quotedCurrent && normalizeLevel(quotedCurrent) !== current) return;
		const supported = (list[1].match(/\b(?:none|off|minimal|low|medium|high|xhigh|max)\b/g) ?? [])
			.map(normalizeLevel)
			.filter((v): v is ThinkingLevel => v !== undefined);
		if (!supported.length || supported.includes(current)) return;
		const active = LEVELS.filter((level) => level !== "off");
		const lower = LEVELS.slice(0, LEVELS.indexOf(current))
			.reverse()
			.find((level) => level !== "off" && supported.includes(level));
		const level = lower ?? active.find((level) => supported.includes(level)) ?? (supported.includes("off") ? "off" : undefined);
		return level ? { kind: "thinking", level } : undefined;
	}
	if (
		current !== "off" &&
		/this model does not support (?:reasoning|thinking)|does not support (?:the )?reasoning|unsupported parameter[^\n]*(?:reasoning_effort|thinking)|\b(?:reasoning|thinking) (?:is )?not supported(?:\.|$)/i.test(
			error
		)
	)
		return { kind: "thinking", level: "off" };
}

const CLOCK = /\bresets? (?:at )?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?\s*\(([A-Za-z_+-]+(?:\/[A-Za-z_+-]+)+|UTC)\)/gi;
/** Zoned clocks are accepted only with an explicit IANA timezone in the error. No host-timezone guesses. */
function zonedClock(error: string, now: number): number | undefined {
	const matches = [...error.matchAll(CLOCK)];
	if (matches.length !== 1) return;
	const match = matches[0];
	let hour = Number(match[1]);
	const minute = Number(match[2]);
	const second = Number(match[3] ?? 0);
	if (minute > 59 || second > 59 || (match[4] ? hour < 1 || hour > 12 : hour > 23)) return;
	if (match[4]) hour = (hour % 12) + (match[4].toLowerCase() === "pm" ? 12 : 0);
	try {
		const formatter = new Intl.DateTimeFormat("en-GB", {
			timeZone: match[5],
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
		const local = (at: number): number[] => {
			const p = Object.fromEntries(formatter.formatToParts(at).map((part) => [part.type, part.value]));
			return [Number(p.year), Number(p.month), Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)];
		};
		const [y, m, d, h, min, s] = local(now);
		const day = Date.UTC(y, m - 1, d) + (hour * 3600 + minute * 60 + second <= h * 3600 + min * 60 + s ? 86_400_000 : 0);
		const date = new Date(day);
		const target = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, minute, second);
		let guess = target;
		for (let i = 0; i < 3; i++) {
			const [yy, mm, dd, hh, mi, ss] = local(guess);
			guess += target - Date.UTC(yy, mm - 1, dd, hh, mi, ss);
		}
		const [yy, mm, dd, hh, mi, ss] = local(guess);
		if (Date.UTC(yy, mm - 1, dd, hh, mi, ss) !== target) return;
		for (let offset = -180; offset <= 180; offset += 15) {
			if (!offset) continue;
			const [ay, am, ad, ah, ami, ass] = local(guess + offset * 60_000);
			if (Date.UTC(ay, am - 1, ad, ah, ami, ass) === target) return; // repeated DST clock
		}
		return guess;
	} catch {
		/* Unknown timezone or a nonexistent DST clock: stop, never guess. */
	}
}

/** Facts only. The classifier cannot supply a timestamp or turn arbitrary text into an action. */
export function resetTime(error: string, now: number): number | undefined {
	const relative = [
		...error.matchAll(/(?:try again|retry|resets?)(?: after| in)\s*~?(\d+(?:\.\d+)?)\s*(seconds?|minutes?|hours?)\b/gi),
	];
	const iso = [
		...error.matchAll(
			/\b(?:resets?(?:_at)?(?: at)?|retry after)["'\s:=]+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/gi
		),
	];
	const epoch = [...error.matchAll(/"resets_at"\s*:\s*(\d{10}|\d{13})\b/g)];
	const header = [...error.matchAll(/\bretry-after:\s*(\d+)\b/gi)];
	const clock = zonedClock(error, now);
	if (relative.length + iso.length + epoch.length + header.length + [...error.matchAll(CLOCK)].length !== 1) return;
	if (relative[0]) {
		const tail = error.slice((relative[0].index ?? 0) + relative[0][0].length);
		if (/^\s*(?:,|and)?\s*\d+(?:\.\d+)?\s*(?:seconds?|minutes?|hours?)\b/i.test(tail)) return;
		const unit = relative[0][2].toLowerCase();
		return now + Number(relative[0][1]) * (unit.startsWith("hour") ? 3_600_000 : unit.startsWith("minute") ? 60_000 : 1000);
	}
	if (iso[0]) {
		const text = iso[0][1];
		const calendar = Date.parse(`${text.slice(0, 10)}T00:00:00Z`);
		if (!Number.isFinite(calendar) || new Date(calendar).toISOString().slice(0, 10) !== text.slice(0, 10)) return;
		const at = Date.parse(text);
		return Number.isFinite(at) ? at : undefined;
	}
	if (epoch[0]) return Number(epoch[0][1]) * (epoch[0][1].length === 10 ? 1000 : 1);
	if (header[0]) return now + Number(header[0][1]) * 1000;
	return clock;
}

export function planRecovery(error: string, level: ThinkingLevel, policy: RecoveryPolicy, now: number, used = 0): RecoveryPlan {
	if (/\baborted\b|\bcancell?ed\b|^terminated$/i.test(error))
		return { kind: "stop", reason: "cancelled or ambiguous termination" };
	if (policy.thinkingLevel) {
		const thinking = thinkingPlan(error, level);
		if (thinking) return thinking;
	}
	if (
		policy.imageInput &&
		/image input is not supported|does not support image|vision.*not supported|multimodal.*not supported|unsupported image content/i.test(
			error
		)
	)
		return { kind: "image" };
	const quota =
		/usage_limit|usage limit|session limit|five_hour|insufficient_quota|quota.*(?:exhaust|exceed)|(?:exhaust|exceed).*quota/i.test(
			error
		);
	if (
		!quota &&
		/unauthoriz|forbidden|authentication|credential|api.?key|context.{0,20}(?:length|window)|prompt is too long|policy|moderation|safety/i.test(
			error
		)
	)
		return { kind: "stop", reason: "credentials, context or policy require user action" };
	if (!policy.timedRecovery) return { kind: "stop", reason: "timed recovery disabled" };
	const transient =
		/connection error|fetch failed|timed out|overloaded|service unavailable|rate.limit|too many requests|\b50[234]\b/i.test(
			error
		);
	if (!quota && !transient) return { kind: "stop", reason: "no deterministic recovery rule" };
	const reset = resetTime(error, now);
	if ((quota || /reset|retry-after:|(?:try again|retry)(?: after| in)\s*\d/i.test(error)) && reset === undefined)
		return { kind: "stop", reason: "quota reset time is missing or ambiguous; no guessed wait" };
	const due = reset ?? now + 10_000 * 2 ** Math.min(used, 3);
	if (!Number.isFinite(due) || due <= now || due - now > policy.maxWaitMs)
		return { kind: "stop", reason: "reset is past, invalid or outside the configured wait bound" };
	const safeDue = Math.max(now + 10_000, due + 1000);
	if (safeDue - now > policy.maxWaitMs) return { kind: "stop", reason: "wait plus reset safety margin exceeds bound" };
	return { kind: "wait", due: safeDue, reason: quota ? "quota" : "transient" };
}
