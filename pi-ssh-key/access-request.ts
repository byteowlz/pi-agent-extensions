export const APPROVAL_TIMEOUT_SECONDS = 120;
export const ACCESS_TTL_SECONDS = 900;

export class SSHApprovalError extends Error {
	constructor(readonly reason: "expired" | "cancelled") {
		super(reason === "expired" ? "SSH approval expired. Request fresh approval." : "SSH approval cancelled.");
		this.name = "SSHApprovalError";
	}
}

/** Only our fixed public reasons may cross the tool boundary; never raw child/UI errors. */
export function sshAccessError(error: unknown): Error {
	return error instanceof SSHApprovalError
		? error
		: new Error("SSH access not granted (denied, cancelled, approval expired, or loading failed)");
}

/** Invalidate the continuation AND close its pending UI when the request ends. */
export async function withApprovalDeadline<T>(
	seconds: number,
	signal: AbortSignal | undefined,
	work: (check: () => void, dialogSignal: AbortSignal, deadline: number) => Promise<T>
): Promise<T> {
	const dialogs = new AbortController();
	let active = true;
	let failure: SSHApprovalError | undefined;
	const deadline = Date.now() + seconds * 1000;
	const invalidate = (reason: "expired" | "cancelled") => {
		failure ??= new SSHApprovalError(reason);
		active = false;
		dialogs.abort();
		return failure;
	};
	const check = () => {
		// A protected-presenter deadline may abort the shared signal at the same
		// instant as this domain timer. Preserve expiry instead of relabelling it.
		if (!active || Date.now() >= deadline) throw invalidate("expired");
		if (signal?.aborted) throw invalidate("cancelled");
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abort: (() => void) | undefined;
	try {
		check();
		return await Promise.race([
			Promise.resolve().then(() => {
				check();
				return work(check, dialogs.signal, deadline);
			}),
			new Promise<never>((_, reject) => {
				abort = () => reject(invalidate(Date.now() >= deadline ? "expired" : "cancelled"));
				signal?.addEventListener("abort", abort, { once: true });
				timer = setTimeout(() => reject(invalidate("expired")), seconds * 1000);
			}),
		]);
	} finally {
		active = false;
		if (timer) clearTimeout(timer);
		if (abort) signal?.removeEventListener("abort", abort);
		dialogs.abort();
	}
}

/** Close only the owning custom dialog; ignore late input and remove listeners. */
export function bindDialogAbort<T>(signal: AbortSignal | undefined, done: (value: T) => void, cancelled: T) {
	let settled = false;
	const dispose = () => {
		settled = true;
		signal?.removeEventListener("abort", abort);
	};
	const finish = (value: T) => {
		if (settled) return;
		dispose();
		done(value);
	};
	const abort = () => finish(cancelled);
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	return { finish, dispose };
}

export interface GrantedKey {
	keyPath: string;
	fingerprint?: string;
	expiresAt?: number;
}

/**
 * An unexpired key this session already loaded (i.e. already granted) that
 * satisfies the request. A requested path must match exactly; without a path
 * any live grant qualifies. `held` = fingerprints the agent still reports.
 */
export function findExistingGrant<T extends GrantedKey>(
	keys: Iterable<T>,
	held: ReadonlySet<string>,
	keyPath?: string,
	now = Date.now()
): T | undefined {
	for (const key of keys) {
		if (keyPath && key.keyPath !== keyPath) continue;
		if (typeof key.expiresAt === "number" && key.expiresAt <= now) continue;
		if (!key.fingerprint || !held.has(key.fingerprint)) continue;
		return key;
	}
	return undefined;
}
