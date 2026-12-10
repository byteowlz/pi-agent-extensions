import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type SavedXlatchSession, discoverXlatchSessions, filterXlatchSessions, revalidateXlatchSession } from "./history.js";

interface HistoryOptions {
	root: string;
	blocked?: (session: SavedXlatchSession) => string | undefined;
}
const clean = (text: string): string => text.replace(/\p{Cc}/gu, " ");
export function historyLabel(session: SavedXlatchSession, index: number): string {
	return `${index + 1}. ${clean(session.name || session.lastSlot)} — ${session.id.slice(0, 8)} — ${clean(session.lastSlot)}${session.slot === null ? " (disconnected)" : ""} — ${clean(session.cwd)}`;
}
export function historyJson(rows: SavedXlatchSession[]): string {
	return JSON.stringify(
		{
			sessions: rows.map(({ fingerprint: _fingerprint, ...row }) => ({
				...row,
				resume: { cwd: row.cwd, argv: ["pi", "--session", row.file] },
			})),
		},
		null,
		2
	);
}
function contextPin(ctx: ExtensionCommandContext): string {
	return JSON.stringify([ctx.sessionManager.getSessionId(), ctx.sessionManager.getLeafId(), ctx.cwd]);
}
async function openSaved(
	ctx: ExtensionCommandContext,
	session: SavedXlatchSession,
	pin: string,
	options: HistoryOptions
): Promise<void> {
	if (session.id === ctx.sessionManager.getSessionId()) {
		ctx.ui.notify("This xlatch session is already open here.", "info");
		return;
	}
	await revalidateXlatchSession(session, options.root);
	if (!ctx.isIdle() || contextPin(ctx) !== pin)
		throw new Error("Current session changed or became busy; retry from the intended session");
	if (!path.isAbsolute(session.cwd) || !fs.existsSync(session.cwd) || !fs.statSync(session.cwd).isDirectory())
		throw new Error("The saved work directory is unavailable; restore it before resuming");
	const blocked = options.blocked?.(session);
	if (blocked) throw new Error(blocked);
	const result = await ctx.switchSession(session.file, {
		withSession: async (fresh) => {
			if (fresh.sessionManager.getSessionId() !== session.id) {
				fresh.ui.notify("Session identity changed while opening; resume not confirmed.", "error");
				return;
			}
			fresh.ui.notify(
				`Resumed xlatch session ${session.id.slice(0, 8)}. Existing slot ownership and disconnect settings still apply.`,
				"info"
			);
		},
	});
	if (result.cancelled) ctx.ui.notify("xlatch session resume cancelled.", "info");
}

export function registerSavedSessionCommands(
	pi: ExtensionAPI,
	options: HistoryOptions
): { browse: (query: string, ctx: ExtensionCommandContext) => Promise<void> } {
	const run = async (args: string, ctx: ExtensionCommandContext, direct: boolean): Promise<void> => {
		try {
			if (!ctx.isIdle()) throw new Error("Finish or cancel the active turn before opening another session");
			const pin = contextPin(ctx);
			ctx.ui.notify("Finding saved xlatch sessions (metadata only)…", "info");
			const all = await discoverXlatchSessions(options.root);
			const query = args.trim();
			const rows =
				direct && query
					? all.filter((row) => row.id === query || (query.length >= 8 && row.id.startsWith(query)))
					: filterXlatchSessions(all, query);
			if (!rows.length) {
				ctx.ui.notify("No matching saved xlatch sessions. Only explicit xlatch markers qualify; names alone do not.", "info");
				return;
			}
			if (direct && query) {
				if (rows.length !== 1) throw new Error("Ambiguous session ID; use /xlatch-sessions to select an exact session");
				await openSaved(ctx, rows[0], pin, options);
				return;
			}
			if (!ctx.hasUI) {
				console.log(historyJson(rows));
				return;
			}
			if (contextPin(ctx) !== pin) throw new Error("Current session changed during discovery; retry the list");
			const labels = rows.map(historyLabel);
			const selected = await ctx.ui.select("Resume a saved xlatch session", [...labels, "Cancel"]);
			if (!selected || selected === "Cancel") return;
			const session = rows[labels.indexOf(selected)];
			if (session) await openSaved(ctx, session, pin, options);
		} catch (error) {
			ctx.ui.notify(`xlatch sessions: ${error instanceof Error ? error.message : "could not open session"}`, "error");
		}
	};
	pi.registerCommand("xlatch-sessions", {
		description: "List only saved xlatch conversations; optional filter matches slot, name, ID or work directory.",
		handler: (args, ctx) => run(args, ctx, false),
	});
	pi.registerCommand("xlatch-resume", {
		description: "Resume a saved xlatch conversation by exact/unambiguous session ID, or choose from the xlatch-only picker.",
		handler: (args, ctx) => run(args, ctx, true),
	});
	return { browse: (query, ctx) => run(query, ctx, false) };
}
