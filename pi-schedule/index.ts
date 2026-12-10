/**
 * pi-schedule — `/schedule` recurring prompts delivered into this session.
 *
 *   /schedule hourly "check the board"          session-scoped (this session)
 *   /schedule hourly "check the board" --project project-scoped (captain runs it)
 *   /schedule                                   list armed actions + next run
 *   /schedule pause|resume [n|id]               pause/resume one (or all)
 *   /schedule run [n|id]                        fire one now
 *   /schedule remove <n|id>                     delete
 *   /schedule export                            print headless skdlr equivalents
 *
 * Scope semantics (see schedule.ts): session schedules always arm in their own
 * session; project schedules arm only in the session that holds the project's
 * captain claim, so a project check never fires twice. With no captain claimed
 * they stay dormant and say so.
 *
 * The agent-facing sibling is the `sleep` tool (see sleep.ts): the model sets a
 * one-shot wake-up, its turn ends via `terminate: true`, and the timer delivers
 * a "[wake-up]" message into this session — no long-running bash sleep. Gated
 * by `sleep.mode` in pi-schedule.json: "off", "allow" (default), "ask".
 */

import * as path from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type MessageRenderer,
	defineTool,
	getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { herdrDrop, herdrResume, herdrSleeping } from "./herdr.js";
import { MAX_QUEUE_AGE_MS, type QueuedDelivery, drainQueue, ensureDeliverer, startInbox } from "./inbox.js";
import { registerLazy } from "./lazy.js";
import {
	type ScheduleScope,
	type ScheduledAction,
	addAction,
	agentDirectory,
	findAction,
	formatActions,
	formatInterval,
	markActionRun,
	parseInterval,
	projectOwnership,
	readActions,
	removeAction,
	setActionEnabled,
	setActionSkdlr,
	skdlrExportCommand,
	splitArgs,
	statusSummary,
} from "./schedule.js";
import { buildLink, parseOwnedSchedules, removeSchedule, runSkdlr } from "./skdlr.js";
import {
	DEFAULT_SLEEP_CONFIG,
	NOTE_MAX_CHARS,
	type SleepConfig,
	WAKE_MESSAGE_TYPE,
	type Wake,
	type WakeDetails,
	addWake,
	clampNote,
	clearWake,
	formatClock,
	formatWakes,
	loadSleepConfig,
	readWakes,
	removeWake,
	resolveDuration,
	sleepNotice,
	sleepStatus,
	wakeDetails,
	wakeMessage,
	wakeSummary,
} from "./sleep.js";

import { registerRecoveryWakeBridge } from "./recovery.js";

const SLEEP_TOOL_NAME = "sleep";

interface SleepDetails {
	id: string;
	durationMs: number;
	fireAt: string;
	note: string;
	/** The note was longer than the cue budget and was trimmed. */
	noteTruncated: boolean;
}

/** A delivery that carries structured identity instead of a bare user prompt. */
interface CustomDelivery {
	customType: string;
	content: string;
	display: boolean;
	details: unknown;
}

type Delivery = string | CustomDelivery;

/**
 * The extension API types the senders as `void`, while the session methods behind
 * them return promises. Attach the failure path when a promise comes back, so a
 * rejected delivery is reported instead of becoming an unhandled rejection.
 */
function settleDelivery(sent: unknown, failed: (error: unknown) => void): void {
	if (sent && typeof (sent as Promise<unknown>).then === "function") void (sent as Promise<unknown>).catch(failed);
}

/**
 * Draw a wake-up as its own block instead of a "You" bubble: the header carries
 * the timings, the note is the body. Collapsed hides the envelope the model
 * needs; expanding adds the ids and any extra latency.
 */
const renderWakeMessage: MessageRenderer<WakeDetails> = (message, { expanded }, theme) => {
	const details = message.details;
	const box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));
	const label = theme.fg("customMessageLabel", "\x1b[1mWake-up\x1b[22m");
	box.addChild(new Text(details ? `${label} ${theme.fg("dim", wakeSummary(details))}` : label, 0, 0));
	box.addChild(new Spacer(1));
	const note = details?.note.trim() ?? "";
	if (note)
		box.addChild(
			new Markdown(note, 0, 0, getMarkdownTheme(), {
				color: (value: string) => theme.fg("customMessageText", value),
			})
		);
	else box.addChild(new Text(theme.fg("dim", "no note was set"), 0, 0));
	if (expanded && details) {
		const ids = `${details.id} · due ${formatClock(details.fireAt)} · woke ${formatClock(details.wokeAt)}`;
		const pending = details.pending > 0 ? ` · ${details.pending} still pending` : "";
		box.addChild(new Spacer(1));
		box.addChild(new Text(theme.fg("dim", `${ids}${pending}`), 0, 0));
	}
	return box;
};

/** A failed tool result that still explains the fix. */
const sleepError = (text: string): { content: [{ type: "text"; text: string }]; details: undefined; isError: true } => ({
	content: [{ type: "text", text }],
	details: undefined,
	isError: true,
});

interface ArmedAction {
	action: ScheduledAction;
	scope: ScheduleScope;
	timer: ReturnType<typeof setInterval>;
}

export default function piSchedule(pi: ExtensionAPI): void {
	registerLazy(pi);
	let armed: ArmedAction[] = [];
	let ctxRef: ExtensionContext | undefined;
	/** Deliveries parked because pi was compacting when a timer fired. */
	let parked: Delivery[] = [];
	let compacting = false;

	const sessionKey = (ctx: ExtensionContext): string => ctx.sessionManager.getSessionId();

	const disarm = (): void => {
		for (const entry of armed) clearInterval(entry.timer);
		armed = [];
	};

	const publishStatus = (ctx: ExtensionContext | undefined): void => {
		if (!ctx) return;
		try {
			const actions = armed.map((entry) => entry.action);
			ctx.ui.setStatus("schedule", statusSummary(actions));
		} catch {
			// status is cosmetic
		}
	};

	/** Send one delivery now: a plain prompt, or an attributed custom message. */
	const sendNow = (ctx: ExtensionContext, delivery: Delivery): void => {
		const failed = (error: unknown): void => {
			if (/compaction is in progress/i.test((error as Error)?.message ?? "")) {
				compacting = true;
				parked.push(delivery);
				return;
			}
			ctx.ui.notify(`schedule: delivery failed: ${(error as Error)?.message ?? error}`, "error");
		};
		try {
			if (typeof delivery === "string") {
				settleDelivery(
					ctx.isIdle() ? pi.sendUserMessage(delivery) : pi.sendUserMessage(delivery, { deliverAs: "followUp" }),
					failed
				);
				return;
			}
			const message = {
				customType: delivery.customType,
				content: delivery.content,
				display: delivery.display,
				details: delivery.details,
			};
			// triggerTurn: a wake-up has to start a run, exactly as a user prompt would.
			settleDelivery(
				ctx.isIdle()
					? pi.sendMessage(message, { triggerTurn: true })
					: pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" }),
				failed
			);
		} catch (error) {
			failed(error);
		}
	};

	const deliver = (delivery: Delivery): void => {
		const ctx = ctxRef;
		if (!ctx) return;
		if (compacting) {
			parked.push(delivery);
			return;
		}
		sendNow(ctx, delivery);
	};

	/** Re-read stores and re-arm. Cheap enough to call on every change. */
	const arm = (ctx: ExtensionContext): void => {
		disarm();
		ctxRef = ctx;
		const key = sessionKey(ctx);

		const localOnly = (action: ScheduledAction): boolean => action.enabled && action.delivery !== "skdlr";
		const sessionActions = readActions("session", key).filter(localOnly);
		for (const action of sessionActions) armOne(ctx, action, "session", key);

		const ownership = projectOwnership(ctx.cwd, key);
		if (ownership.armed) {
			const projectActions = readActions("project", ctx.cwd).filter(localOnly);
			for (const action of projectActions) armOne(ctx, action, "project", ctx.cwd);
		}

		publishStatus(ctx);
	};

	const armOne = (ctx: ExtensionContext, action: ScheduledAction, scope: ScheduleScope, key: string): void => {
		const timer = setInterval(() => {
			// Re-check before every tick: edits, pauses and captain handover must
			// apply without a restart, and a former captain must stop firing.
			const live = readActions(scope, key).find((candidate) => candidate.id === action.id);
			if (!live || !live.enabled) return;
			if (scope === "project" && !projectOwnership(ctx.cwd, sessionKey(ctx)).armed) {
				ctx.ui.notify("schedule: project checks stopped (this session is no longer the captain).", "info");
				arm(ctx);
				return;
			}
			markActionRun(scope, key, live.id);
			deliver(live.text);
			publishStatus(ctx);
		}, action.intervalMs);
		timer.unref?.();
		armed.push({ action, scope, timer });
	};

	pi.registerCommand("schedule", {
		description:
			'Recurring in-session prompts: /schedule hourly "check the board" (session) or add --project so the project captain runs it; no argument lists actions.',
		handler: async (args, ctx) => {
			const tokens = splitArgs(args);
			const scope: ScheduleScope = tokens.includes("--project") ? "project" : "session";
			const rest = tokens.filter((token) => token !== "--project");
			const [sub = "list", ...tail] = rest;
			const key = scope === "session" ? sessionKey(ctx) : ctx.cwd;

			// "list" is both a subcommand and a no-argument default.
			const isSubcommand = ["list", "pause", "resume", "run", "remove", "rm", "export", "link", "unlink", "skdlr"].includes(sub);

			if (!isSubcommand) {
				// /schedule <interval> "<prompt>"
				const parsed = parseInterval(sub);
				const text = tail
					.join(" ")
					.replace(/^"(.*)"$/s, "$1")
					.trim();
				if ("error" in parsed) {
					ctx.ui.notify(`schedule: ${parsed.error}`, "error");
					return;
				}
				if (!text) {
					ctx.ui.notify('Usage: /schedule <interval> "<prompt>" [--project]', "warning");
					return;
				}
				if (scope === "project") {
					const ownership = projectOwnership(ctx.cwd, sessionKey(ctx));
					if (!ownership.armed) {
						// Still store it: it arms the moment this session claims the project.
						const { actions, action } = addAction("project", key, { text, intervalMs: parsed.intervalMs });
						ctx.ui.notify(
							`Stored project check every ${formatInterval(action.intervalMs)}: ${text}\n  id: ${action.id}\n  dormant — ${ownership.reason}\n  it arms when this session holds the claim (/captain claim)`,
							"info"
						);
						void actions;
						return;
					}
				}
				const { action } = addAction(scope, key, { text, intervalMs: parsed.intervalMs });
				arm(ctx);
				ctx.ui.notify(
					`Scheduled every ${formatInterval(action.intervalMs)} (${scope} scope): ${text}\n  id: ${action.id}\n  next check in ${formatInterval(action.intervalMs)}`,
					"info"
				);
				return;
			}

			if (sub === "list") {
				const sessionActions = readActions("session", key);
				const projectActions = readActions("project", ctx.cwd);
				const ownership = projectOwnership(ctx.cwd, sessionKey(ctx));
				const blocks = [`session scope (${key.slice(0, 8)}):\n${formatActions(sessionActions)}`];
				blocks.push(
					`project scope (${path.basename(ctx.cwd) || ctx.cwd})${ownership.armed ? "" : ` — dormant: ${ownership.reason}`}:\n${formatActions(projectActions)}`
				);
				ctx.ui.notify(blocks.join("\n\n"), "info");
				return;
			}

			if (sub === "link" || sub === "unlink" || sub === "skdlr") {
				const sessionId = sessionKey(ctx);
				// Resolve a selector across both scopes: linking is about an action,
				// and requiring --project to find an action you just listed is a trap.
				const resolvedScope = (selector: string): { scope: ScheduleScope; key: string; action?: ScheduledAction } => {
					const inScope = findAction(readActions(scope, key), selector);
					if (inScope) return { scope, key, action: inScope };
					const other: ScheduleScope = scope === "session" ? "project" : "session";
					const otherKey = other === "session" ? sessionId : ctx.cwd;
					const elsewhere = findAction(readActions(other, otherKey), selector);
					return elsewhere ? { scope: other, key: otherKey, action: elsewhere } : { scope, key };
				};
				const actions = readActions(scope, key);

				if (sub === "skdlr") {
					const result = await runSkdlr(["list"]);
					const owned = result.ok ? parseOwnedSchedules(result.stdout ?? "") : [];
					const linked = actions.filter((action) => action.skdlr);
					const lines = [
						`backend: ${result.ok ? "reachable" : `unavailable (${result.stderr ?? "skdlr failed"})`}`,
						`linked actions (${scope} scope): ${linked.length === 0 ? "none" : ""}`,
						...linked.map(
							(action) => `  ${action.skdlr?.name}  ${action.skdlr?.schedule}  →  ${action.label ?? action.text.slice(0, 50)}`
						),
					];
					if (owned.length > 0) {
						lines.push("", "skdlr schedules owned by this extension:");
						for (const entry of owned) lines.push(`  ${entry.name}${entry.status ? ` [${entry.status}]` : ""}`);
					}
					lines.push("", 'link: /schedule link <n|id> --schedule "<cron|natural>" [--queue]');
					ctx.ui.notify(lines.join("\n"), result.ok ? "info" : "warning");
					return;
				}

				if (sub === "unlink") {
					const selector = rest.slice(1).join(" ").trim() || rest[0] || "";
					const found = resolvedScope(selector);
					const action = found.action;
					if (!action) {
						ctx.ui.notify(`schedule: no action matches "${selector}" in either scope`, "error");
						return;
					}
					if (!action.skdlr) {
						ctx.ui.notify(`schedule: "${action.id}" is not linked to skdlr (using the in-session timer)`, "info");
						return;
					}
					const removal = await removeSchedule(action.skdlr.name);
					setActionSkdlr(found.scope, found.key, action.id, undefined);
					arm(ctx);
					ctx.ui.notify(
						removal.removed
							? `Unlinked ${action.skdlr.name}; the in-session timer is back (${formatInterval(action.intervalMs)}).`
							: `Cleared the link locally, but skdlr still lists ${action.skdlr.name}: ${removal.stderr ?? "remove it manually with skdlr remove <name> --yes"}`,
						removal.removed ? "info" : "warning"
					);
					return;
				}

				// link:  /schedule link <n|id> --schedule "0 9 * * 1-5" [--queue]
				const whenIndex = rest.indexOf("--schedule");
				const scheduleExpr = whenIndex === -1 ? "" : (rest[whenIndex + 1] ?? "").trim();
				const queueWanted = rest.includes("--queue");
				const selectorTokens = rest
					.slice(1)
					.filter((token) => token !== "--queue")
					.slice(0, whenIndex === -1 ? undefined : Math.max(0, whenIndex - 1));
				const selector = selectorTokens.join(" ").trim();
				const found = selector ? resolvedScope(selector) : { scope, key };
				const action = found.action;
				if (!action || !scheduleExpr) {
					ctx.ui.notify(
						'Usage: /schedule link <n|id> --schedule "<cron|natural>" [--queue]\n  e.g. /schedule link 1 --schedule "0 9 * * 1-5"',
						"warning"
					);
					return;
				}
				if (action.skdlr) {
					ctx.ui.notify(`schedule: "${action.id}" is already linked as ${action.skdlr.name}; unlink first`, "warning");
					return;
				}

				const link = buildLink({
					scope: found.scope,
					project: ctx.cwd,
					action,
					sessionId,
					schedule: scheduleExpr,
					nodePath: process.execPath,
					deliverer: ensureDeliverer(),
					agentDir: agentDirectory(),
					queue: queueWanted,
				});
				const created = await runSkdlr(link.args);
				if (!created.ok) {
					ctx.ui.notify(`schedule: skdlr refused the link: ${created.stderr ?? "unknown error"}\n  ${link.preview}`, "error");
					return;
				}
				setActionSkdlr(found.scope, found.key, action.id, { name: link.name, schedule: scheduleExpr });
				arm(ctx);
				ctx.ui.notify(
					[
						`Linked "${action.label ?? action.text}" to skdlr (${found.scope} scope).`,
						`  skdlr:    ${link.name}  (${scheduleExpr})`,
						`  delivers: this session (${sessionId.slice(0, 8)}) via the inbox socket`,
						"  the in-session timer for this action is off, so it cannot fire twice",
						queueWanted
							? "  --queue: a missed run is parked and delivered on the next start"
							: "  no --queue: a run with no live session fails visibly",
						"",
						`  skdlr show ${link.name}`,
					].join("\n"),
					"info"
				);
				return;
			}

			if (sub === "export") {
				const actions = [...readActions("session", key), ...readActions("project", ctx.cwd)];
				if (actions.length === 0) {
					ctx.ui.notify("schedule: nothing to export", "info");
					return;
				}
				ctx.ui.notify(
					[
						"Headless equivalents (skdlr). Each runs a separate `pi -p` in this project,",
						"so it cannot share this session's state; keep the in-session timer unless",
						"the work belongs headless:",
						"",
						...actions.map((action) => skdlrExportCommand(ctx.cwd, action)),
					].join("\n"),
					"info"
				);
				return;
			}

			const selector = tail.join(" ").trim();
			if (sub === "pause" || sub === "resume") {
				const enabled = sub === "resume";
				if (selector) {
					const { action } = setActionEnabled(scope, key, selector, enabled);
					if (!action) {
						ctx.ui.notify(`schedule: no action matches "${selector}" in ${scope} scope`, "error");
						return;
					}
					arm(ctx);
					ctx.ui.notify(`${enabled ? "Resumed" : "Paused"}: ${action.label ?? action.text}`, "info");
					return;
				}
				for (const action of readActions(scope, key)) setActionEnabled(scope, key, action.id, enabled);
				arm(ctx);
				ctx.ui.notify(`All ${scope} actions ${enabled ? "resumed" : "paused"}.`, "info");
				return;
			}

			if (sub === "run") {
				const actions = readActions(scope, key);
				const action = selector ? findAction(actions, selector) : actions[0];
				if (!action) {
					ctx.ui.notify("Usage: /schedule run [n|id]", "warning");
					return;
				}
				markActionRun(scope, key, action.id);
				deliver(action.text);
				ctx.ui.notify(`Ran now: ${action.label ?? action.text}`, "info");
				return;
			}

			// remove / rm
			const { removed } = removeAction(scope, key, selector);
			if (!removed) {
				ctx.ui.notify(`schedule: no action matches "${selector}" in ${scope} scope`, "error");
				return;
			}
			arm(ctx);
			ctx.ui.notify(`Removed: ${removed.label ?? removed.text}`, "info");
		},
	});

	pi.registerCommand("schedules", {
		description: "Alias of /schedule (list) — recurring in-session prompts.",
		handler: async (_args, ctx) => {
			const sessionActions = readActions("session", sessionKey(ctx));
			const projectActions = readActions("project", ctx.cwd);
			const ownership = projectOwnership(ctx.cwd, sessionKey(ctx));
			ctx.ui.notify(
				[
					`session scope:\n${formatActions(sessionActions)}`,
					`project scope${ownership.armed ? "" : ` (dormant: ${ownership.reason})`}:\n${formatActions(projectActions)}`,
				].join("\n\n"),
				"info"
			);
		},
	});

	// ---------------------------------------------------------------------------
	// Agent wake-ups: the sleep tool (see sleep.ts)
	// ---------------------------------------------------------------------------

	let sleepConfig: SleepConfig = { ...DEFAULT_SLEEP_CONFIG };
	/** Live timers for pending wakes, keyed by wake id. */
	const sleepTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const recoveryWakes = new Map<string, () => void>();

	const disarmSleeps = (): void => {
		for (const timer of sleepTimers.values()) clearTimeout(timer);
		sleepTimers.clear();
		recoveryWakes.clear();
		stopSleepTicker();
	};

	const publishSleepStatus = (ctx: ExtensionContext | undefined): void => {
		if (!ctx) return;
		try {
			const pending = readWakes(sessionKey(ctx));
			ctx.ui.setStatus("sleep", sleepStatus(pending));
			if (pending.length > 0) ensureSleepTicker();
			else stopSleepTicker();
			// herdr stays truthful: idle + notice while a wake is pending, released
			// once the pending set is empty (herdr.ts gates on HERDR_ENV). Its
			// notice is absolute-clock only, so ticker republishes never re-send it.
			if (pending.length > 0) herdrSleeping(sleepNotice(pending));
			else herdrResume();
		} catch {
			// status is cosmetic
		}
	};

	/** Status text is set once per publish; this re-publishes so the countdown ticks. */
	let sleepTicker: ReturnType<typeof setInterval> | undefined;
	const ensureSleepTicker = (): void => {
		if (sleepTicker) return;
		sleepTicker = setInterval(() => publishSleepStatus(ctxRef), 30_000);
		sleepTicker.unref?.();
	};
	const stopSleepTicker = (): void => {
		if (!sleepTicker) return;
		clearInterval(sleepTicker);
		sleepTicker = undefined;
	};

	/** mode "off" hides the tool from the model; takes effect on session start/reload. */
	const deactivateSleepTool = (): void => {
		try {
			const active = pi.getActiveTools();
			if (active.includes(SLEEP_TOOL_NAME)) pi.setActiveTools(active.filter((name) => name !== SLEEP_TOOL_NAME));
		} catch {
			// best effort; execute() still refuses calls when off
		}
	};

	const armWake = (ctx: ExtensionContext, key: string, wakeId: string, fireAt: string): void => {
		const due = Date.parse(fireAt);
		const delay = Number.isFinite(due) ? Math.max(0, due - Date.now()) : 0;
		const timer = setTimeout(() => {
			sleepTimers.delete(wakeId);
			fireWake(ctx, key, wakeId);
		}, delay);
		timer.unref?.();
		sleepTimers.set(wakeId, timer);
	};

	/** Deliver a wake as an attributed custom message, never as a bare user prompt. */
	const deliverWake = (key: string, wake: Wake, now = Date.now()): void => {
		const pending = readWakes(key);
		const details = wakeDetails(wake, now, pending);
		deliver({
			customType: WAKE_MESSAGE_TYPE,
			content: wakeMessage(wake, now, pending),
			display: true,
			details,
		});
	};

	/** Re-read the store before firing so a cancel that raced the timer wins. */
	const fireWake = (ctx: ExtensionContext, key: string, wakeId: string): void => {
		const wake = readWakes(key).find((candidate) => candidate.id === wakeId);
		if (!wake) return;
		clearWake(key, wakeId);
		if (wake.recoveryToken) {
			const resume = recoveryWakes.get(wake.recoveryToken);
			recoveryWakes.delete(wake.recoveryToken);
			resume?.();
		} else deliverWake(key, wake);
		publishSleepStatus(ctx);
	};

	/** Re-arm pending wakes on start; one that passed while closed is delivered late, once. */
	const resumeSleeps = (ctx: ExtensionContext): void => {
		const key = sessionKey(ctx);
		const now = Date.now();
		for (const wake of readWakes(key)) {
			// Reload/session resume has no original guard capability: never replay recovery.
			if (wake.recoveryToken) {
				clearWake(key, wake.id);
				continue;
			}
			const fireAt = Date.parse(wake.fireAt);
			if (!Number.isFinite(fireAt)) {
				clearWake(key, wake.id);
				continue;
			}
			if (fireAt <= now) {
				clearWake(key, wake.id);
				deliverWake(key, wake, now);
			} else {
				armWake(ctx, key, wake.id, wake.fireAt);
			}
		}
		publishSleepStatus(ctx);
	};

	registerRecoveryWakeBridge(pi, {
		context: () => ctxRef,
		create: (request, durationMs) => {
			const ctx = ctxRef;
			if (!ctx) throw new Error("Session no longer available");
			const key = request.sessionId;
			const policy = JSON.stringify(loadSleepConfig(ctx.cwd));
			const { wake } = addWake(key, {
				note: "Retry unchanged request after provider reset/retry time.",
				durationMs,
				recoveryToken: request.token,
			});
			recoveryWakes.set(request.token, () => {
				if (
					ctxRef === ctx &&
					ctx.sessionManager.getSessionId() === key &&
					ctx.isIdle() &&
					request.guard() &&
					JSON.stringify(loadSleepConfig(ctx.cwd)) === policy
				)
					request.resume();
			});
			armWake(ctx, key, wake.id, wake.fireAt);
			publishSleepStatus(ctx);
			return {
				isPending: () =>
					recoveryWakes.has(request.token) &&
					readWakes(key).some((candidate) => candidate.id === wake.id && candidate.recoveryToken === request.token),
				cancel: () => {
					// A cancelled/fired ID can be reused by a normal wake: match the owner token.
					const owned = readWakes(key).some((candidate) => candidate.id === wake.id && candidate.recoveryToken === request.token);
					const liveOwner = recoveryWakes.delete(request.token);
					if (owned) clearWake(key, wake.id);
					if (owned && liveOwner && ctxRef?.sessionManager.getSessionId() === key) {
						const timer = sleepTimers.get(wake.id);
						if (timer) clearTimeout(timer);
						sleepTimers.delete(wake.id);
					}
					publishSleepStatus(ctxRef);
				},
			};
		},
	});

	pi.registerMessageRenderer(WAKE_MESSAGE_TYPE, renderWakeMessage);

	pi.registerTool(
		defineTool({
			name: SLEEP_TOOL_NAME,
			label: "Sleep",
			description:
				'End your turn and get woken after a delay. Use this instead of a long-running `sleep` bash command when you are waiting for a build, job or callback and nothing useful can be done meanwhile: the timer holds nothing, your turn ends at once, and a "[wake-up]" message carrying your note arrives when it fires.',
			promptGuidelines: [
				"Prefer the sleep tool over `sleep <n>` bash commands for waits of a minute or more; pass a note saying what to check or continue when you wake.",
				`Keep the note a resume cue, not a status dump: at most ${NOTE_MAX_CHARS} characters ("check run B ~07:45; QA ETA 18:35"). Your context survives the sleep, and the note is also shown to the human.`,
				"After a sleep call that was the turn's only tool call, end your turn; the wake-up arrives as a new message.",
			],
			parameters: Type.Object({
				duration: Type.String({ description: 'How long to sleep, e.g. "20m", "90s", "1h"' }),
				note: Type.Optional(
					Type.String({
						description: `Resume cue delivered in the wake-up message and shown to the human: what to check or continue when you wake (max ${NOTE_MAX_CHARS} chars)`,
					})
				),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				if (sleepConfig.mode === "off") return sleepError('sleep is disabled (sleep.mode "off" in pi-schedule.json)');
				if (!ctx.hasUI && ctx.mode !== "rpc" && ctx.mode !== "tui")
					return sleepError(
						"sleep is not available in print/json sessions: the process exits after the run, so nothing could wake it. Use /schedule export for timed headless runs instead."
					);
				const parsed = resolveDuration(params.duration, sleepConfig);
				if ("error" in parsed)
					return sleepError(`${parsed.error}. Usage: sleep { duration: "20m", note?: "what to check when you wake" }`);
				const key = sessionKey(ctx);
				if (readWakes(key).length >= sleepConfig.maxPending)
					return sleepError(
						`at most ${sleepConfig.maxPending} wake-up(s) can be pending; wait for one to fire or ask the user to run /sleep cancel`
					);
				const cue = clampNote(params.note ?? "");
				const { wake } = addWake(key, { note: cue.note, durationMs: parsed.durationMs });
				armWake(ctx, key, wake.id, wake.fireAt);
				publishSleepStatus(ctx);
				const truncation = cue.truncated
					? `\nNote trimmed to ${NOTE_MAX_CHARS} chars: keep it a resume cue (what to check when you wake), not a status dump — your context survives the sleep.`
					: "";
				return {
					content: [
						{
							type: "text",
							text: `Sleeping for ${formatInterval(wake.durationMs)} (wake ${wake.id}, fires at ${formatClock(wake.fireAt)}). Your turn ends now; the "[wake-up]" message${cue.note ? " with your note" : ""} will wake you.${truncation}`,
						},
					],
					details: {
						id: wake.id,
						durationMs: wake.durationMs,
						fireAt: wake.fireAt,
						note: cue.note,
						noteTruncated: cue.truncated,
					} satisfies SleepDetails,
					terminate: true,
				};
			},
		})
	);

	// mode "ask": confirm every sleep call before it runs; invalid input is
	// rejected here so the user is never asked to approve a call that cannot work.
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== SLEEP_TOOL_NAME) return;
		try {
			const input = event.input as Record<string, unknown>;
			const policy = loadSleepConfig(ctx.cwd);
			if (policy.mode === "off") return { block: true, reason: 'sleep is disabled (sleep.mode "off")' };
			const raw = typeof input.duration === "string" ? input.duration : "";
			const parsed = resolveDuration(raw, policy);
			if ("error" in parsed) return { block: true, reason: `sleep refused: ${parsed.error}` };
			if (policy.mode !== "ask") return;
			if (!ctx.hasUI)
				return {
					block: true,
					reason:
						'sleep mode is "ask" and this session has no UI to approve it; set sleep.mode to "allow" in pi-schedule.json to permit it without prompting',
				};
			const note = typeof input.note === "string" && input.note.trim() ? ` — ${input.note.trim()}` : "";
			const session = sessionKey(ctx);
			const approved = await ctx.ui.confirm(
				"Allow sleep?",
				`The agent wants to sleep for ${formatInterval(parsed.durationMs)}${note} and end its turn until then.`
			);
			if (approved === true && sessionKey(ctx) === session && JSON.stringify(loadSleepConfig(ctx.cwd)) === JSON.stringify(policy))
				return;
			return { block: true, reason: "sleep was not approved for the current session and policy" };
		} catch {
			return { block: true, reason: "sleep approval could not be verified; continue without waiting" };
		}
	});

	pi.registerCommand("sleep", {
		description:
			"Agent wake-ups set with the sleep tool: /sleep lists them, /sleep cancel <n|id> cancels one, /sleep clear cancels all.",
		handler: async (args, ctx) => {
			const key = sessionKey(ctx);
			const [sub = "list", ...tail] = splitArgs(args);
			if (sub === "list") {
				ctx.ui.notify(`sleep mode: ${sleepConfig.mode} (sleep.mode in pi-schedule.json)\n${formatWakes(readWakes(key))}`, "info");
				return;
			}
			if (sub === "clear") {
				const wakes = readWakes(key);
				for (const wake of wakes) clearWake(key, wake.id);
				disarmSleeps();
				publishSleepStatus(ctx);
				ctx.ui.notify(wakes.length === 0 ? "No pending wake-ups." : `Cancelled ${wakes.length} wake-up(s).`, "info");
				return;
			}
			if (sub === "cancel") {
				const selector = tail.join(" ").trim();
				if (!selector) {
					ctx.ui.notify("Usage: /sleep cancel <n|id>", "warning");
					return;
				}
				const { removed } = removeWake(key, selector);
				if (!removed) {
					ctx.ui.notify(`sleep: no wake-up matches "${selector}"`, "error");
					return;
				}
				recoveryWakes.delete(removed.recoveryToken ?? "");
				const timer = sleepTimers.get(removed.id);
				if (timer) {
					clearTimeout(timer);
					sleepTimers.delete(removed.id);
				}
				publishSleepStatus(ctx);
				ctx.ui.notify(`Cancelled: ${removed.id}${removed.note.trim() ? ` — ${removed.note.trim()}` : ""}`, "info");
				return;
			}
			ctx.ui.notify("Usage: /sleep [list|cancel <n|id>|clear]", "warning");
		},
	});

	pi.on("agent_start", async () => {
		// Any run start — the wake itself or a user prompt — supersedes the sleep
		// claim, so a stale idle report can never mask real activity.
		herdrResume();
	});

	pi.on("agent_settled", async (_event, ctx) => {
		// A run that ended with wakes still pending (e.g. the user prompted while
		// asleep) re-claims the idle + notice state.
		publishSleepStatus(ctx);
	});

	// Keep scheduler inbox/timer arm and disarm together in the lifecycle hooks.
	/** Inbox socket for external schedulers (skdlr) + deliverer script. */
	let inbox: { close: () => void; path: string } | undefined;

	const closeInbox = (): void => {
		inbox?.close();
		inbox = undefined;
	};

	const openInbox = (ctx: ExtensionContext): void => {
		closeInbox();
		const sessionId = ctx.sessionManager.getSessionId();
		try {
			ensureDeliverer();
		} catch (error) {
			ctx.ui.notify(`schedule: could not write the deliverer script: ${(error as Error)?.message ?? error}`, "warning");
		}
		inbox = startInbox({
			sessionId,
			onDelivery: (delivery) => {
				deliver(delivery.text);
				ctx.ui.notify(`schedule: delivered via ${delivery.source ?? "inbox"}`, "info");
				publishStatus(ctx);
			},
			onError: (message) => ctx.ui.notify(`schedule: inbox unavailable: ${message}`, "warning"),
		});
	};

	/** Deliver whatever a scheduler parked while this session was closed. */
	const drainMissed = (ctx: ExtensionContext): void => {
		const { deliveries, dropped } = drainQueue(ctx.sessionManager.getSessionId());
		if (deliveries.length === 0 && dropped === 0) return;
		for (const item of deliveries) deliverMissedOne(item);
		if (dropped > 0)
			ctx.ui.notify(
				`schedule: dropped ${dropped} stale queued check(s) (older than ${Math.round(MAX_QUEUE_AGE_MS / 3_600_000)}h)`,
				"warning"
			);
	};

	const deliverMissedOne = (item: QueuedDelivery): void => {
		const age = item.ageMs > 60_000 ? `[scheduled ${Math.round(item.ageMs / 60_000)}m ago] ` : "";
		deliver(`${age}${item.text}`);
	};

	pi.on("session_start", async (_event, ctx) => {
		disarmSleeps();
		ctxRef = ctx;
		sleepConfig = loadSleepConfig(ctx.cwd);
		if (sleepConfig.mode === "off") deactivateSleepTool();
		publishSleepStatus(ctx);
		if (!ctx.hasUI && ctx.mode !== "rpc" && ctx.mode !== "tui") {
			// Single-shot print/json: never keep timers or sockets alive.
			disarm();
			disarmSleeps();
			closeInbox();
			publishStatus(ctx);
			return;
		}
		openInbox(ctx);
		drainMissed(ctx);
		arm(ctx);
		resumeSleeps(ctx);
	});

	pi.on("session_before_compact", async () => {
		compacting = true;
		return undefined;
	});

	const settle = (): void => {
		if (!compacting) return;
		compacting = false;
		const queued = parked;
		parked = [];
		const ctx = ctxRef;
		if (!ctx) return;
		for (const delivery of queued) {
			try {
				sendNow(ctx, delivery);
			} catch {
				// The next tick will run it again; do not spin on a broken delivery.
			}
		}
	};

	pi.on("session_compact", async () => {
		settle();
		return undefined;
	});

	pi.on("session_compact_failed", async () => {
		settle();
		return undefined;
	});

	pi.on("session_shutdown", async () => {
		disarm();
		disarmSleeps();
		herdrDrop();
		closeInbox();
		ctxRef = undefined;
		parked = [];
		compacting = false;
	});
}
