import { AsyncLocalStorage } from "node:async_hooks";
import { type VisibilityCaller, canSeeSession } from "./local-visibility.js";

export type { VisibilityCaller } from "./local-visibility.js";

/** An optional in-process host check. It can narrow, never widen, the local
 * marker policy. Callbacks are not part of the worker wire format. */
export type HistoryVisibility = (file: string, caller: Readonly<VisibilityCaller>) => boolean;

interface HistoryScope {
	caller: Readonly<VisibilityCaller>;
	checks: readonly HistoryVisibility[];
}

const scope = new AsyncLocalStorage<HistoryScope>();
export function withHistoryCaller<T>(caller: VisibilityCaller, work: () => T, visibility?: HistoryVisibility): T {
	const inherited = scope.getStore()?.checks ?? [];
	const checks = visibility ? [...inherited, visibility] : inherited;
	return scope.run({ caller: Object.freeze({ cwd: caller.cwd, sessionId: caller.sessionId }), checks }, work);
}

export function historyFileVisible(file: string): boolean {
	const current = scope.getStore();
	try {
		const caller = current?.caller ?? { cwd: process.cwd(), sessionId: null };
		return canSeeSession(file, caller) && (current?.checks.every((check) => check(file, caller) === true) ?? true);
	} catch {
		return false;
	}
}

export function assertHistoryVisible(file: string): void {
	if (!historyFileVisible(file)) throw Error("No accessible session found");
}
