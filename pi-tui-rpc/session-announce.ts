/**
 * "I am here" announcement to the personal Runner (oqto-0dfq).
 *
 * A hint, never authority: JSONL over a private Unix stream socket, one line in,
 * one ack line out. The Runner still re-validates the session file through its
 * existing header/ownership/symlink/root/pin checks before listing it.
 *
 * Payload is the pinned v1 shape from Core (session-announce); it is implemented
 * here ahead of the vendored bundle because Core has not published the manifest
 * yet. When it does, the bundle is vendored and these literals move behind the
 * generated types/fixtures.
 *
 * Never blocks Pi: the send is detached, bounded to a few short retries over
 * ~1 s, and silent when no Runner is listening.
 */

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import net from "node:net";
import { isAbsolute, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { socketDirectory } from "./socket-path.js";

export const SESSION_ANNOUNCE_SOCKET_NAME = "pi-session-announce.sock";
/** Runner-written pointer for a configured socket root that differs from our default. */
export const SESSION_ANNOUNCE_POINTER_NAME = "oqto-session-announce.path";

export type SessionAnnounceReason = "start" | "new" | "switch" | "fork" | "resume";

/** Pinned v1 payload shape (snake_case on the wire). */
export interface SessionAnnounceV1 {
	v: 1;
	kind: "session_announce";
	reason: SessionAnnounceReason;
	session_file: string;
	session_id: string;
	cwd: string;
	pid: number;
	/** Hint only: may be absent and need not exist yet. */
	live_socket?: string | null;
	/** Fork lineage hint; absolute canonical path or null. Never authority. */
	previous_session_file?: string | null;
}

export interface SessionAnnounceAckV1 {
	v: 1;
	ok: boolean;
	result: "listed" | "duplicate" | "denied" | "invalid";
	detail?: string;
}

export type AnnounceValidationCode =
	| "empty"
	| "not_utf8"
	| "malformed"
	| "too_large"
	| "wrong_kind"
	| "wrong_version"
	| "invalid_path"
	| "invalid_id"
	| "invalid_pid";

const REASONS = new Set<SessionAnnounceReason>(["start", "new", "switch", "fork", "resume"]);
const ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const ANNOUNCE_KEYS = new Set([
	"v",
	"kind",
	"reason",
	"session_file",
	"session_id",
	"cwd",
	"pid",
	"live_socket",
	"previous_session_file",
]);

function validAnnouncePath(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > 4096) return false;
	if (!isAbsolute(value) || value.includes("\\0")) return false;
	if (value.endsWith("/")) return false;
	for (const segment of value.split("/")) if (segment === "." || segment === "..") return false;
	return true;
}

/**
 * Client-side mirror of the Core v1 wire validation, used before sending and in
 * fixture-parity tests. The Runner remains authoritative.
 */
export function validateSessionAnnounce(
	value: unknown
): { ok: true; announce: SessionAnnounceV1 } | { ok: false; code: AnnounceValidationCode } {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, code: "malformed" };
	const record = value as Record<string, unknown>;
	for (const key of Object.keys(record)) if (!ANNOUNCE_KEYS.has(key)) return { ok: false, code: "malformed" };
	if (record.v !== 1) return { ok: false, code: typeof record.v === "number" ? "wrong_version" : "malformed" };
	if (record.kind !== "session_announce") return { ok: false, code: "wrong_kind" };
	if (typeof record.reason !== "string" || !REASONS.has(record.reason as SessionAnnounceReason))
		return { ok: false, code: "malformed" };
	if (!validAnnouncePath(record.session_file)) return { ok: false, code: "invalid_path" };
	if (typeof record.session_id !== "string" || !ID_PATTERN.test(record.session_id)) return { ok: false, code: "invalid_id" };
	if (!validAnnouncePath(record.cwd)) return { ok: false, code: "invalid_path" };
	if (typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) || record.pid <= 0)
		return { ok: false, code: "invalid_pid" };
	if (record.live_socket !== undefined && record.live_socket !== null && !validAnnouncePath(record.live_socket))
		return { ok: false, code: "invalid_path" };
	if (
		record.previous_session_file !== undefined &&
		record.previous_session_file !== null &&
		!validAnnouncePath(record.previous_session_file)
	)
		return { ok: false, code: "invalid_path" };
	return { ok: true, announce: record as unknown as SessionAnnounceV1 };
}

export interface AnnounceOptions {
	socketPath?: string;
	/** Test/override directory used for the Runner pointer fallback. */
	socketDirectory?: string;
	/** Disable the pointer-file fallback (tests/inspection). */
	pointerFallback?: boolean;
	/** Bounded retry schedule; total stays around one second by default. */
	retryDelaysMs?: number[];
	connectTimeoutMs?: number;
	responseTimeoutMs?: number;
}

const DEFAULT_RETRY_DELAYS = [0, 150, 400];
const DEFAULT_CONNECT_TIMEOUT = 150;
const DEFAULT_RESPONSE_TIMEOUT = 150;
const MAX_ACK_BYTES = 4096;
const DEBUG = process.env.PI_SESSION_ANNOUNCE_DEBUG === "1";

/** Bounded stderr diagnostics; silent unless PI_SESSION_ANNOUNCE_DEBUG=1. */
function log(kind: string, detail: Record<string, unknown>, _force = false): void {
	if (!DEBUG) return;
	try {
		const line = JSON.stringify({ kind, ...detail });
		process.stderr.write(`[session-announce] ${line.slice(0, 1000)}\n`);
	} catch {
		// diagnostics must never break the announce
	}
}

const debug = (kind: string, detail: Record<string, unknown>) => log(kind, detail);

/** `$OQTO_SESSION_ANNOUNCE_SOCKET`, else the shared private socket directory. */
export function announceSocketPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
	const override = env.OQTO_SESSION_ANNOUNCE_SOCKET?.trim();
	return override && isAbsolute(override) ? override : join(socketDirectory(env, platform), SESSION_ANNOUNCE_SOCKET_NAME);
}

/**
 * Map Pi's `session_start.reason` onto the announce reasons.
 *
 * Pi reports `startup | reload | new | resume | fork`; a user-chosen session
 * switch is a `resume` with `previousSessionFile`. `reload` is an extension
 * runtime reload of the same session, so it is not announced.
 */
export function reasonFromSessionStart(reason: string, previousSessionFile?: string): SessionAnnounceReason | undefined {
	switch (reason) {
		case "startup":
			return "start";
		case "new":
			return "new";
		case "fork":
			return "fork";
		case "resume":
			return previousSessionFile ? "switch" : "resume";
		default:
			return undefined;
	}
}

/** Canonical absolute path, or undefined when it cannot be used safely. */
function canonicalPath(value: string): string | undefined {
	try {
		if (!isAbsolute(value)) return undefined;
		return realpathSync.native(value);
	} catch {
		return undefined;
	}
}

export function buildSessionAnnounce(
	reason: SessionAnnounceReason,
	sessionFile: string | null,
	sessionId: string | null,
	cwd: string,
	liveSocket?: string | null,
	pid: number = process.pid,
	previousSessionFile?: string | null
): SessionAnnounceV1 | undefined {
	if (!sessionFile || !sessionId || !ID_PATTERN.test(sessionId)) return undefined;
	const file = canonicalPath(sessionFile);
	const directory = canonicalPath(cwd);
	if (!file || !directory) return undefined;
	// Core v1: optional lineage hint; only fork carries it, absolute or null.
	const previous = reason === "fork" && previousSessionFile ? (canonicalPath(previousSessionFile) ?? null) : null;
	const announce: SessionAnnounceV1 = {
		v: 1,
		kind: "session_announce",
		reason,
		session_file: file,
		session_id: sessionId,
		cwd: directory,
		pid,
		...(liveSocket && isAbsolute(liveSocket) ? { live_socket: liveSocket } : {}),
		previous_session_file: previous,
	};
	return validateSessionAnnounce(announce).ok ? announce : undefined;
}

export function readAnnouncePointer(directory: string): string | undefined {
	const pointerPath = join(directory, SESSION_ANNOUNCE_POINTER_NAME);
	try {
		const stat = lstatSync(pointerPath);
		if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
		if ((stat.mode & 0o777) !== 0o600) return undefined;
		if (process.getuid && stat.uid !== process.getuid()) return undefined;
		const value = readFileSync(pointerPath, "utf8").split("\n")[0]?.trim() ?? "";
		if (!isAbsolute(value) || value.length === 0 || value.length > 1024) return undefined;
		return value;
	} catch {
		return undefined;
	}
}

function readAck(socket: net.Socket): Promise<SessionAnnounceAckV1 | undefined> {
	return new Promise((resolve, reject) => {
		let buffer = "";
		const finish = () => {
			socket.off("data", onData);
			socket.off("error", onError);
			socket.off("close", onClose);
			resolve(parseAck(buffer));
		};
		const onData = (chunk: Buffer | string) => {
			buffer += chunk.toString();
			if (Buffer.byteLength(buffer) > MAX_ACK_BYTES) {
				finish();
				return;
			}
			const newline = buffer.indexOf("\n");
			if (newline !== -1) {
				buffer = buffer.slice(0, newline);
				finish();
			}
		};
		const onError = (error: Error) => {
			socket.off("data", onData);
			socket.off("close", onClose);
			reject(error);
		};
		const onClose = () => {
			socket.off("data", onData);
			socket.off("error", onError);
			resolve(parseAck(buffer));
		};
		socket.on("data", onData);
		socket.once("error", onError);
		socket.once("close", onClose);
	});
}

function parseAck(line: string): SessionAnnounceAckV1 | undefined {
	if (!line.trim()) return undefined;
	try {
		const value = JSON.parse(line) as Partial<SessionAnnounceAckV1>;
		if (value.v !== 1 || typeof value.ok !== "boolean" || typeof value.result !== "string") return undefined;
		return value as SessionAnnounceAckV1;
	} catch {
		return undefined;
	}
}

function attemptOnce(
	payload: SessionAnnounceV1,
	socketPath: string,
	connectTimeoutMs: number,
	responseTimeoutMs: number
): Promise<SessionAnnounceAckV1 | undefined> {
	return new Promise((resolve, reject) => {
		const socket = net.createConnection({ path: socketPath });
		socket.unref();
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			socket.destroy();
			reject(new Error("announce timeout"));
		}, connectTimeoutMs + responseTimeoutMs);
		timer.unref?.();
		const done = (error?: Error, ack?: SessionAnnounceAckV1) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			if (error) reject(error);
			else resolve(ack);
		};
		socket.once("error", (error) => done(error));
		socket.once("connect", () => {
			socket.write(`${JSON.stringify(payload)}\n`);
			const responseTimer = setTimeout(() => done(new Error("announce ack timeout")), responseTimeoutMs);
			responseTimer.unref?.();
			void readAck(socket).then(
				(ack) => {
					clearTimeout(responseTimer);
					done(undefined, ack);
				},
				(error) => {
					clearTimeout(responseTimer);
					done(error instanceof Error ? error : new Error(String(error)));
				}
			);
		});
		socket.once("close", () => {
			// A peer that closes before connect/ack is a failed attempt.
			done(new Error("announce socket closed"));
		});
	});
}

/**
 * Send one announce with bounded retries. Resolves to the last ack (if any), or
 * undefined. Never throws and never keeps the process alive.
 */
export async function sendSessionAnnounce(
	payload: SessionAnnounceV1,
	options: AnnounceOptions = {}
): Promise<SessionAnnounceAckV1 | undefined> {
	const primary = options.socketPath ?? announceSocketPath();
	const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
	const connectTimeout = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT;
	const responseTimeout = options.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT;

	const tryPath = async (socketPath: string, schedule: number[]): Promise<SessionAnnounceAckV1 | undefined> => {
		for (const delay of schedule) {
			if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay).unref?.());
			try {
				const ack = await attemptOnce(payload, socketPath, connectTimeout, responseTimeout);
				debug("send-ok", { socketPath, ack: ack ?? null });
				return ack;
			} catch (error) {
				debug("send-fail", { socketPath, error: error instanceof Error ? error.message : String(error) });
			}
		}
		return undefined;
	};

	debug("send-start", { primary, retries: delays.length });
	const primaryResult = await tryPath(primary, delays);
	if (primaryResult) return primaryResult;

	// A configured Runner socket root that differs from our default is published
	// as a 0600 pointer file. Try it exactly once, only when the primary failed.
	if (options.pointerFallback === false) return undefined;
	const pointer = readAnnouncePointer(options.socketDirectory ?? socketDirectory());
	debug("pointer", { pointer: pointer ?? null });
	if (!pointer || pointer === primary) return undefined;
	return tryPath(pointer, [0]);
}

interface WatchState {
	generation: number;
	timer: NodeJS.Timeout | null;
}

const watch: WatchState = { generation: 0, timer: null };

/** Stop a pending "wait for the session file" watcher (shutdown/switch). */
export function cancelSessionAnnounceWatch(): void {
	watch.generation += 1;
	if (watch.timer) {
		clearInterval(watch.timer);
		watch.timer = null;
	}
}

export interface WatchOptions {
	/** How long to wait for Pi to create the JSONL (it is lazy: first prompt). */
	timeoutMs?: number;
	intervalMs?: number;
}

/**
 * Pi creates the session JSONL lazily on the first prompt, so a fresh
 * `session_start` often has no file yet. Poll briefly (detached) and announce
 * once when it appears; the Runner acks a repeat as `duplicate`, so this is
 * idempotent. Never blocks Pi and never keeps the process alive.
 */
function watchForSessionFile(
	reason: SessionAnnounceReason,
	ctx: ExtensionContext,
	previousSessionFile: string | null,
	liveSocket: string | undefined,
	options: AnnounceOptions & WatchOptions
): void {
	cancelSessionAnnounceWatch();
	const generation = watch.generation;
	const timeout = options.timeoutMs ?? Number.POSITIVE_INFINITY;
	const deadline = timeout === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : Date.now() + timeout;
	const interval = options.intervalMs ?? 250;
	log("watch-start", { reason, timeout, interval, liveSocket: liveSocket ?? null });
	watch.timer = setInterval(() => {
		if (generation !== watch.generation || Date.now() > deadline) {
			log("watch-stop", { reason, sessionId: ctx.sessionManager.getSessionId() ?? null });
			cancelSessionAnnounceWatch();
			return;
		}
		// Use the CURRENT id/file: Pi may assign the real session id only when it
		// first persists, after session_start. A switch replaces this watcher via
		// the next announceSessionStart call.
		const sessionId = ctx.sessionManager.getSessionId() ?? null;
		const sessionFile = ctx.sessionManager.getSessionFile() ?? null;
		if (!sessionId || !sessionFile) return;
		const payload = buildSessionAnnounce(
			reason,
			sessionFile,
			sessionId,
			ctx.cwd ?? ctx.sessionManager.getCwd(),
			liveSocket,
			process.pid,
			previousSessionFile
		);
		if (!payload) {
			debug("watch-payload-unavailable", { reason, sessionId, sessionFile });
			return;
		}
		cancelSessionAnnounceWatch();
		const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
		log("watch-fire", { reason, sessionId, sessionFile, bytes });
		if (bytes > 8192) return;
		void sendSessionAnnounce(payload, options).then((ack) => log("watch-ack", { reason, sessionId, ack: ack ?? null }));
	}, interval);
	watch.timer.unref?.();
}

/**
 * Fire-and-forget announce for a `session_start` event.
 *
 * Returns immediately; the socket work is detached so Pi startup and session
 * switches never wait on the Runner. When Pi has not created the JSONL yet
 * (fresh herdr Pi: file appears on the first prompt), a bounded watcher
 * announces as soon as the file exists.
 */
export function announceSessionStart(
	event: { reason: string; previousSessionFile?: string },
	ctx: ExtensionContext,
	_liveSocket: string,
	options: AnnounceOptions = {}
): void {
	const reason = reasonFromSessionStart(event.reason, event.previousSessionFile);
	if (!reason) return;
	// Only announce the bridge socket when the Runner provided it: a default
	// os.tmpdir socket may be outside a configured Runner socket root and would
	// be refused. Omitting it is valid.
	const runnerLiveSocket = process.env.PI_TUI_RPC_SOCKET?.trim() || undefined;
	const sessionId = ctx.sessionManager.getSessionId() ?? null;
	const sessionFile = ctx.sessionManager.getSessionFile() ?? null;
	if (!sessionId) return;
	const payload = buildSessionAnnounce(
		reason,
		sessionFile,
		sessionId,
		ctx.cwd ?? ctx.sessionManager.getCwd(),
		runnerLiveSocket,
		process.pid,
		event.previousSessionFile ?? null
	);
	if (!payload) {
		// Fresh sessions have no JSONL until the first prompt; Pi may even report a
		// path before creating it. Watch until the file actually canonicalizes.
		log("announce-deferred", { reason, sessionId, sessionFile });
		watchForSessionFile(
			reason,
			ctx,
			event.previousSessionFile ?? null,
			runnerLiveSocket,
			options as AnnounceOptions & WatchOptions
		);
		return;
	}
	if (Buffer.byteLength(JSON.stringify(payload), "utf8") > 8192) return;
	cancelSessionAnnounceWatch();
	void sendSessionAnnounce(payload, options);
}
