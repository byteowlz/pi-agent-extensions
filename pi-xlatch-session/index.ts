/**
 * xlatch-session — expose ONE running pi session as a dynamic xlatch share action.
 *
 * Architecture
 *   iPhone share sheet
 *     -> xlatch daemon (user mode, same UID)
 *     -> command adapter  ~/.pi/agent/xlatch-pi/adapter.py  (stdin JSON)
 *     -> private Unix socket  ~/.pi/agent/xlatch-pi/slots/<slot>.sock  (0600)
 *     -> this extension -> pi.sendUserMessage(...)  -> ack back to the phone
 *
 * Session binding
 *   The manifest pins `--socket <abs path>` in its fixed args, so an action
 *   always addresses exactly one slot. Shared content carries no session
 *   selector and the adapter ignores any socket/session field in the payload.
 *   A "slot" is a stable named mailbox; a session claims it with /xlatch.
 *   Because the manifest bytes are stable, the revision digest is stable, so a
 *   slot is approved and granted once and reused by any session afterwards.
 *
 * Compaction window: pi core refuses prompts while compacting and throws
 * "Cannot submit a prompt while compaction is in progress." Rather than
 * bouncing the share, deliveries are parked (bounded FIFO) and flushed on
 * session_compact / session_compact_failed (both fire, even for aborted
 * compactions). The phone still gets an immediate ok + "parked" ack.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { type ParkedContent, type ParkedItem, formatParkedContent, formatParkedList } from "./src/later.js";
import { acknowledgeShare, bindMailbox, mailboxContains, pendingShares } from "./src/mailbox.js";
import { checkedContent, checkedItems, laterOutputSchema, listOutput, readOutput } from "./src/output.js";
import { SlotEndpoint, recoverSocket, removeDeadSocket, socketLive } from "./src/slot.js";

const execFileAsync = promisify(execFile);

const ROOT = path.join(os.homedir(), ".pi", "agent", "xlatch-pi");
const SLOT_DIR = path.join(ROOT, "slots");
const INCOMING = path.join(os.homedir(), "xlatch", "incoming");
const MANIFEST_DIR = path.join(ROOT, "manifests");
const LEGACY_ADAPTER = path.join(ROOT, "adapter.py");
const BUNDLED_ADAPTER = fileURLToPath(new URL("./adapter.py", import.meta.url));
const ADAPTER_DIGEST = createHash("sha256").update(fs.readFileSync(BUNDLED_ADAPTER)).digest("hex");
const ADAPTER = path.join(ROOT, "adapters", `${ADAPTER_DIGEST}.py`);
const CLAIMS = path.join(ROOT, "claims.json");
const ICON = fileURLToPath(new URL("./assets/pi-coding-agent.svg", import.meta.url));
const ICON_DARK = fileURLToPath(new URL("./assets/pi-coding-agent-dark.svg", import.meta.url));
const STATE_ENTRY = "xlatch-session-slot";
const SLOT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Cap for messages parked while compaction runs; beyond this we bounce. */
const PARK_LIMIT = 50;
/** How often parked messages re-attempt delivery after a compaction end event. */
const PARK_RETRY_MS = 3_000;
/** Give up actively retrying parked deliveries after this many attempts. */
const PARK_RETRY_MAX = 200;
/** A share parked while pi compacts its context. */
interface ParkedDelivery {
	body: string;
	label: string;
}

/** What the adapter forwards over the socket. */
interface SharePayload {
	mailbox_id?: string;
	mailbox_session?: string;
	kind?: string;
	mime_type?: string | null;
	text?: string;
	path?: string;
	name?: string;
	bytes?: number;
	file_mime_type?: string | null;
	note?: string | null;
}

/** One entry of `xlatch list --json`. */
interface CapabilityRecord {
	status?: string;
	revision?: string;
	manifest?: {
		id?: string;
		execution?: { sha256?: string };
	};
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** pi core's throw when a prompt lands mid-compaction (from session.prompt()). */
function isCompactionRefusal(err: unknown): boolean {
	return /compaction is in progress/i.test(errorMessage(err));
}

interface Claim {
	token?: string;
	sessionId: string;
	pid: number;
	cwd: string;
	sessionName?: string;
}

function readClaims(): Record<string, Claim> {
	try {
		return JSON.parse(fs.readFileSync(CLAIMS, "utf8"));
	} catch {
		return {};
	}
}

function writeClaims(claims: Record<string, Claim>): void {
	fs.mkdirSync(ROOT, { recursive: true });
	fs.writeFileSync(CLAIMS, JSON.stringify(claims, null, 2), { mode: 0o600 });
}

function slotSocket(slot: string): string {
	return path.join(SLOT_DIR, `${slot}.sock`);
}

function manifestPath(slot: string): string {
	return path.join(MANIFEST_DIR, `${slot}.json`);
}

function installAdapter(): void {
	const bundled = fs.readFileSync(BUNDLED_ADAPTER);
	fs.mkdirSync(path.dirname(ADAPTER), { recursive: true, mode: 0o700 });
	// Preserve bytes pinned by existing approvals while a new revision is reviewed.
	if (!fs.existsSync(LEGACY_ADAPTER)) fs.writeFileSync(LEGACY_ADAPTER, bundled, { flag: "wx", mode: 0o700 });
	try {
		if (fs.readFileSync(ADAPTER).equals(bundled)) {
			fs.chmodSync(ADAPTER, 0o700);
			return;
		}
	} catch {
		// Missing or unreadable adapters are replaced atomically below.
	}
	const temporary = path.join(ROOT, `.adapter-${process.pid}-${Date.now()}.tmp`);
	try {
		fs.writeFileSync(temporary, bundled, { flag: "wx", mode: 0o700 });
		fs.renameSync(temporary, ADAPTER);
	} finally {
		try {
			fs.unlinkSync(temporary);
		} catch {
			// rename already consumed the temporary file.
		}
	}
}

function buildManifest(slot: string) {
	return {
		id: `pi.send.${slot}`,
		title: `Send to pi (${slot})`,
		description: `Deliver shared text, links, or files to the pi session currently connected to the ${slot} slot. Files are copied to the target machine and Pi receives their local path.`,
		accepts: ["*/*"],
		file_input: "path",
		input_schema: {
			type: "object",
			required: ["mime_type"],
			properties: {
				text: { type: "string" },
				mime_type: { type: "string" },
				file: {
					type: "object",
					required: ["name", "mime_type"],
					properties: {
						name: { type: "string" },
						mime_type: { type: "string" },
						data_base64: { type: "string" },
						artifact_id: { type: "string" },
						size: { type: "integer", minimum: 0 },
					},
					oneOf: [{ required: ["data_base64"] }, { required: ["artifact_id", "size"] }],
					additionalProperties: false,
				},
			},
			additionalProperties: false,
		},
		output_schema: { type: "object" },
		execution: {
			kind: "command",
			program: ADAPTER,
			// Destination is fixed here, never supplied by the phone.
			args: ["--socket", slotSocket(slot), "--dir", INCOMING],
			sha256: ADAPTER_DIGEST,
		},
		timeout_seconds: 60,
	};
}

async function registerSlot(slot: string): Promise<{ id: string; revision?: string; status?: string }> {
	fs.mkdirSync(MANIFEST_DIR, { recursive: true });
	const file = manifestPath(slot);
	// Stable bytes => stable revision => approve/grant once per slot.
	fs.writeFileSync(file, `${JSON.stringify(buildManifest(slot), null, 2)}\n`);
	const { stdout } = await execFileAsync("xlatch", ["register", file, "--icon", ICON, "--icon-dark", ICON_DARK, "--json"], {
		maxBuffer: 4 * 1024 * 1024,
	});
	try {
		const parsed = JSON.parse(stdout);
		return { id: `pi.send.${slot}`, revision: parsed?.revision, status: parsed?.status };
	} catch {
		return { id: `pi.send.${slot}` };
	}
}

/** Reachability is diagnostic only: never prune another session after a timeout. */
async function unavailableSlots(keep?: string): Promise<string[]> {
	const unavailable: string[] = [];
	for (const slot of Object.keys(readClaims())) {
		if (slot !== keep && !(await socketLive(slotSocket(slot)))) unavailable.push(slot);
	}
	return unavailable;
}

/** The slot this session last held, from its own persisted state entries. */
function lastClaimedSlot(ctx: ExtensionContext): string | undefined {
	const entries = ctx.sessionManager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === "custom" && entry.customType === STATE_ENTRY) {
			const data = entry.data as { slot?: string | null; sessionId?: string } | undefined;
			// Forks copy custom entries. Only restore a claim owned by THIS session.
			if (data?.sessionId && data.sessionId !== ctx.sessionManager.getSessionId()) return undefined;
			// Legacy entries have no owner: keep ordinary resumes compatible, but
			// never trust inherited legacy state in a fork (including CLI startup).
			if (!data?.sessionId && ctx.sessionManager.getHeader?.()?.parentSession) return undefined;
			return data?.slot ?? undefined;
		}
	}
	return undefined;
}

/** Registrations pinning an adapter digest that no longer matches disk. */
async function staleRegistrations(): Promise<string[]> {
	try {
		const live = ADAPTER_DIGEST;
		const { stdout } = await execFileAsync("xlatch", ["list", "--json"], { maxBuffer: 4 * 1024 * 1024 });
		return JSON.parse(stdout)
			.filter((c: CapabilityRecord) => {
				const sha = c.manifest?.execution?.sha256;
				return c.manifest?.id?.startsWith("pi.send.") && sha && sha !== live;
			})
			.map((c: CapabilityRecord) => `${c.manifest?.id} (${c.status})`);
	} catch {
		return [];
	}
}

async function laterList(signal?: AbortSignal): Promise<ParkedItem[]> {
	const { stdout } = await execFileAsync("xlatch", ["later", "list", "--json"], { maxBuffer: 4 * 1024 * 1024, signal });
	return checkedItems(JSON.parse(stdout));
}

async function laterRead(id: string, signal?: AbortSignal): Promise<ParkedContent> {
	const { stdout } = await execFileAsync("xlatch", ["later", "read", id, "--directory", INCOMING, "--json"], {
		maxBuffer: 4 * 1024 * 1024,
		signal,
	});
	return checkedContent(JSON.parse(stdout));
}

async function laterRemove(id: string, signal?: AbortSignal): Promise<void> {
	await execFileAsync("xlatch", ["later", "remove", id, "--json"], { maxBuffer: 4 * 1024 * 1024, signal });
}

function createShareServer(handle: (payload: SharePayload) => unknown): net.Server {
	return net.createServer((conn) => {
		let buf = "";
		let consumed = false;
		conn.setEncoding("utf8");
		const reply = (obj: unknown) => {
			try {
				conn.write(`${JSON.stringify(obj)}\n`);
			} catch {
				/* peer gone */
			}
			conn.end();
		};
		conn.on("data", (chunk) => {
			if (consumed) return;
			buf += chunk;
			if (buf.length > 512 * 1024) return reply({ ok: false, error: "payload too large" });
			const nl = buf.indexOf("\n");
			if (nl === -1) return;
			consumed = true;
			let payload: SharePayload;
			try {
				payload = JSON.parse(buf.slice(0, nl));
			} catch {
				return reply({ ok: false, error: "malformed payload" });
			}
			try {
				reply(handle(payload));
			} catch (error) {
				reply({ ok: false, error: `Could not accept share: ${errorMessage(error)}` });
			}
		});
		conn.on("error", () => conn.destroy());
		setTimeout(() => conn.destroy(), 20_000).unref?.();
	});
}

export default function xlatchSession(pi: ExtensionAPI) {
	installAdapter();
	let server: net.Server | undefined;
	let boundSlot: string | undefined;
	let activeSessionId: string | undefined;
	let ctxRef: ExtensionContext | undefined;
	let received = 0;
	let endpoint: SlotEndpoint | undefined;
	let healthy = false;
	let checking = false;
	let generation = 0;
	let connecting = false;
	let healthTimer: ReturnType<typeof setInterval> | undefined;
	const mailboxReceipts = new Set<string>();

	const setStatus = () => {
		ctxRef?.ui.setStatus(
			"xlatch",
			boundSlot ? `${boundSlot}${healthy ? "" : " (offline)"}${received ? ` (${received})` : ""}` : undefined
		);
	};

	async function checkHealth(): Promise<void> {
		const current = endpoint;
		const listener = server;
		if (!current || !listener || checking) return;
		checking = true;
		try {
			const reachable = await current.healthy(listener);
			if (current !== endpoint) return;
			if (healthy && !reachable)
				ctxRef?.ui.notify("xlatch connection lost. Shares will wait in its mailbox; use /xlatch status.", "warning");
			if (!healthy && reachable) ctxRef?.ui.notify("xlatch connection restored.", "info");
			healthy = reachable;
			setStatus();
			if (reachable && boundSlot) flushMailbox(boundSlot);
		} catch (error) {
			if (current === endpoint) {
				healthy = false;
				setStatus();
				ctxRef?.ui.notify(`xlatch health check failed: ${errorMessage(error)}`, "warning");
			}
		} finally {
			checking = false;
		}
	}

	/** Drain parked deliveries; retries with backoff while pi still refuses. */
	async function flushParked(parked: ParkedDelivery[], attempt = 0): Promise<void> {
		if (parked.length === 0) return;
		const kept: ParkedDelivery[] = [];
		for (const item of parked) {
			try {
				pi.sendUserMessage(item.body, { deliverAs: "followUp" });
			} catch (err) {
				if (isCompactionRefusal(err)) {
					kept.push(item);
				} else {
					ctxRef?.ui.notify(`xlatch: dropped parked ${item.label}: ${errorMessage(err)}`, "error");
				}
			}
		}
		parked.length = 0;
		parked.push(...kept);
		if (parked.length === 0) return;
		if (attempt >= PARK_RETRY_MAX) {
			ctxRef?.ui.notify(
				`xlatch: ${parked.length} parked message(s) still blocked by compaction; giving up automatic retries.`,
				"warning"
			);
			return;
		}
		setTimeout(() => void flushParked(parked, attempt + 1), PARK_RETRY_MS).unref?.();
	}

	let compacting = false;
	const parkedDeliveries: ParkedDelivery[] = [];

	/** session_compact / session_compact_failed both land here; always a trigger. */
	const settleCompaction = (): void => {
		if (!compacting) return;
		compacting = false;
		void flushParked(parkedDeliveries);
		if (boundSlot) flushMailbox(boundSlot);
	};

	/** Normalize a phone payload into a delivery body, or a reject reason. */
	function parseShare(payload: SharePayload): { label: string; body: string } | { error: string } {
		if (payload?.kind === "file" && typeof payload.path === "string") {
			const kb = Math.max(1, Math.round((payload.bytes ?? 0) / 1024));
			const note = typeof payload.note === "string" ? payload.note.trim() : "";
			const label = note ? "file + note" : "file";
			const body = [...(note ? [note, ""] : []), payload.path, `(${payload.file_mime_type ?? "unknown type"}, ~${kb} KB)`].join(
				"\n"
			);
			return { label, body };
		}
		if (payload?.kind === "text" && typeof payload.text === "string" && payload.text.trim()) {
			const label = payload.mime_type === "text/uri-list" ? "link" : "text";
			const body = `Shared from phone via xlatch (${label}):\n\n${payload.text.trim()}`;
			return { label, body };
		}
		return { error: "Nothing shareable was received." };
	}

	/** Ack a share parked for the compaction window; keep the phone informed. */
	function parkAck(
		body: string,
		label: string,
		reason: string
	): { ok: boolean; error?: string; delivery?: string; text?: string } {
		if (parkedDeliveries.length >= PARK_LIMIT) {
			return { ok: false, error: `Too many messages (${PARK_LIMIT}) are already waiting for compaction to finish.` };
		}
		parkedDeliveries.push({ body, label });
		ctxRef?.ui.notify(`xlatch: ${label} parked until compaction finishes.`, "info");
		return {
			ok: true,
			delivery: "parked",
			text: `${reason}; ${label} will be delivered right after (${boundSlot}).`,
		};
	}

	function deliver(payload: SharePayload): { ok: boolean; text?: string; error?: string; delivery?: string } {
		const parsed = parseShare(payload);
		if ("error" in parsed) return { ok: false, error: parsed.error };

		const { label, body } = parsed;
		const idle = ctxRef?.isIdle() !== false;

		if (compacting && payload.mailbox_id) return { ok: true, delivery: "parked", text: "Saved until Pi finishes compaction." };
		if (compacting) {
			return parkAck(body, label, "pi is compacting its context");
		}

		try {
			// followUp queues safely while streaming; when idle this delivers now
			// and triggers a turn. Omitting deliverAs while streaming throws.
			pi.sendUserMessage(body, { deliverAs: "followUp" });
		} catch (err) {
			if (isCompactionRefusal(err)) {
				// Compaction began after our flag cleared (or its end event raced
				// ahead of the refusal). The refusal itself proves compaction is
				// running, so set the flag: the end event will flush the queue.
				compacting = true;
				if (payload.mailbox_id) return { ok: true, delivery: "parked", text: "Saved until Pi finishes compaction." };
				return parkAck(body, label, "pi began compacting its context");
			}
			return { ok: false, error: `pi refused the message: ${errorMessage(err)}` };
		}

		received += 1;
		setStatus();

		return {
			ok: true,
			delivery: idle ? "immediate" : "queued",
			text: idle
				? `Delivered ${label} to pi (${boundSlot}); the session is responding now.`
				: `Queued ${label} for pi (${boundSlot}); the session is busy and will pick it up next.`,
		};
	}

	function acceptMailbox(payload: SharePayload, slot: string) {
		const sessionId = ctxRef?.sessionManager.getSessionId();
		const id = payload.mailbox_id;
		if (payload.mailbox_session && payload.mailbox_session !== sessionId) {
			return { ok: true, delivery: "parked", text: "Saved for the original Pi session to resume." };
		}
		if (id && (mailboxReceipts.has(id) || !mailboxContains(slotSocket(slot), id))) {
			if (sessionId) acknowledgeShare(slotSocket(slot), id, sessionId);
			return { ok: true, delivery: "immediate", text: "Already accepted by this Pi session." };
		}
		const result = deliver(payload);
		if (result.ok && result.delivery !== "parked" && id && sessionId) {
			mailboxReceipts.add(id);
			try {
				pi.appendEntry("xlatch-mailbox-receipt", { id, sessionId });
				acknowledgeShare(slotSocket(slot), id, sessionId);
			} catch (error) {
				ctxRef?.ui.notify(`xlatch mailbox receipt: ${errorMessage(error)}`, "error");
			}
		}
		return result;
	}

	function flushMailbox(slot: string): void {
		const sessionId = ctxRef?.sessionManager.getSessionId();
		if (!sessionId || compacting) return;
		try {
			for (const share of pendingShares(slotSocket(slot), sessionId)) {
				const result = acceptMailbox(share.payload as SharePayload, slot);
				if (!result.ok || result.delivery === "parked") break;
			}
		} catch (error) {
			ctxRef?.ui.notify(`xlatch mailbox: ${errorMessage(error)}`, "error");
		}
	}

	async function claim(slot: string, ctx: ExtensionContext): Promise<string> {
		if (!SLOT_RE.test(slot)) {
			throw new Error("Slot must be lowercase letters, digits, '-' or '_' (max 32 chars).");
		}
		if (boundSlot || connecting) {
			throw new Error(`This session already holds slot "${boundSlot}". Disconnect first.`);
		}

		const sessionId = ctx.sessionManager.getSessionId();
		const sock = slotSocket(slot);
		fs.mkdirSync(SLOT_DIR, { recursive: true, mode: 0o700 });

		removeDeadSocket(sock, readClaims()[slot]?.pid);
		const owned = new SlotEndpoint(sock);
		const epoch = generation;
		connecting = true;
		const srv = createShareServer((payload) => {
			if (generation !== epoch || endpoint !== owned || !owned.ownsAlias()) {
				return { ok: false, error: "Session connection changed; retry the share." };
			}
			return {
				...acceptMailbox(payload, slot),
				session: ctx.sessionManager.getSessionName() ?? ctx.sessionManager.getSessionId(),
			};
		});

		try {
			await new Promise<void>((resolve, reject) => {
				srv.once("error", reject);
				srv.listen(owned.socket, resolve);
			});
			if (epoch !== generation) throw new Error("Connection cancelled by a session change.");
			fs.chmodSync(owned.socket, 0o600);
			owned.publish();
		} catch (error) {
			owned.close(srv);
			throw error;
		} finally {
			connecting = false;
		}
		endpoint = owned;
		healthy = true;
		healthTimer = setInterval(() => {
			void checkHealth();
		}, 3000);
		healthTimer.unref?.();
		srv.on("error", (error) => {
			if (endpoint !== owned) return;
			healthy = false;
			setStatus();
			ctxRef?.ui.notify(`xlatch listener failed: ${errorMessage(error)}`, "error");
		});
		srv.on("close", () => {
			if (endpoint === owned) {
				healthy = false;
				setStatus();
			}
		});

		server = srv;
		boundSlot = slot;
		received = 0;

		const claims = readClaims();
		claims[slot] = {
			token: owned.token,
			sessionId,
			pid: process.pid,
			cwd: ctx.cwd,
			sessionName: ctx.sessionManager.getSessionName(),
		};
		writeClaims(claims);
		bindMailbox(sock, sessionId);
		pi.appendEntry(STATE_ENTRY, { slot, sessionId });
		setStatus();

		let reg: Awaited<ReturnType<typeof registerSlot>>;
		try {
			reg = await registerSlot(slot);
		} catch (error) {
			if (endpoint === owned) release();
			throw error;
		}
		if (endpoint !== owned) throw new Error("Connection changed during registration.");
		await checkHealth();
		if (!healthy) throw new Error("The session socket is unavailable. Run /xlatch status.");
		return [
			`Connected this session to xlatch slot "${slot}".`,
			`  action:   ${reg.id}`,
			`  revision: ${reg.revision ?? "(see xlatch list)"}`,
			`  status:   ${reg.status ?? "pending"}`,
			"",
			reg.status === "active"
				? "Already approved — share from the phone now."
				: [
						"Approve and grant (one time per slot):",
						`  xlatch approve ${reg.id} --revision ${reg.revision ?? "REV"} --allow-host-execution`,
						`  xlatch grant <DEVICE_ID> ${reg.id} --revision ${reg.revision ?? "REV"}`,
						"With an approver device configured, approve in the iOS app instead: Server -> Action approvals.",
					].join("\n"),
		].join("\n");
	}

	function release(explicit = false): string | undefined {
		generation += 1;
		clearInterval(healthTimer);
		healthTimer = undefined;
		const slot = boundSlot;
		const owned = endpoint;
		const listener = server;
		endpoint = undefined;
		server = undefined;
		boundSlot = undefined;
		healthy = false;
		if (owned && listener) owned.close(listener);
		if (slot && owned) {
			const claims = readClaims();
			if (claims[slot]?.token === owned.token) {
				delete claims[slot];
				writeClaims(claims);
			}
		}
		if (explicit) pi.appendEntry(STATE_ENTRY, { slot: null, sessionId: ctxRef?.sessionManager.getSessionId() });
		setStatus();
		return slot;
	}

	pi.on("session_start", (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (activeSessionId !== undefined && activeSessionId !== sessionId) release();
		activeSessionId = sessionId;
		ctxRef = ctx;
		mailboxReceipts.clear();
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== "xlatch-mailbox-receipt") continue;
			const data = entry.data as { id?: string; sessionId?: string };
			if (data?.sessionId === sessionId && typeof data.id === "string") mailboxReceipts.add(data.id);
		}
		setStatus();
		// /reload and resume both re-enter here after release(); restore the link
		// so the phone target does not silently disappear.
		// A new or forked session must never inherit its parent's slot.
		const mayRestore = event.reason === "reload" || event.reason === "startup" || event.reason === "resume";
		const epoch = generation;
		void (async () => {
			if (boundSlot || !mayRestore || epoch !== generation) return;
			const prior = lastClaimedSlot(ctx);
			if (!prior) return;
			flushMailbox(prior);
			// On /reload this handler can run while the previous instance still
			// holds the socket, so poll briefly instead of bailing on first look.
			for (let attempt = 0; attempt < 8; attempt++) {
				if (boundSlot || epoch !== generation) return;
				if (!(await socketLive(slotSocket(prior)))) {
					try {
						await claim(prior, ctx);
						ctx.ui.notify(`xlatch: reconnected slot "${prior}".`, "info");
					} catch (error) {
						ctx.ui.notify(`xlatch could not reconnect "${prior}": ${errorMessage(error)}`, "warning");
					}
					return;
				}
				await new Promise((r) => setTimeout(r, 400));
			}
			if (epoch === generation) ctx.ui.notify(`xlatch slot "${prior}" is held by another session; not reconnected.`, "warning");
		})();
	});

	// Park-then-flush across the compaction window: pi core refuses prompts
	// while compacting (session.prompt() throws "Cannot submit a prompt while
	// compaction is in progress"), so shares that arrive mid-compaction would
	// otherwise bounce and be lost. session_compact and session_compact_failed
	// both fire even for cancelled compactions, so the flush always has a trigger.
	pi.on("session_before_compact", () => {
		compacting = true;
		return undefined;
	});
	pi.on("session_compact", () => {
		settleCompaction();
		return undefined;
	});
	pi.on("session_compact_failed", () => {
		settleCompaction();
		return undefined;
	});

	pi.on("session_shutdown", () => {
		parkedDeliveries.length = 0;
		compacting = false;
		release();
	});

	async function connectTo(slot: string, ctx: ExtensionCommandContext): Promise<void> {
		try {
			ctx.ui.notify(await claim(slot, ctx), "info");
		} catch (err) {
			ctx.ui.notify(`xlatch connect failed: ${errorMessage(err)}`, "error");
		}
	}

	function disconnect(ctx: ExtensionCommandContext): void {
		const was = release(true);
		ctx.ui.notify(was ? `Disconnected from xlatch slot "${was}".` : "This session is not connected.", "info");
	}

	async function recover(slot: string, ctx: ExtensionCommandContext): Promise<void> {
		if (!SLOT_RE.test(slot)) {
			ctx.ui.notify("Use /xlatch recover <slot>, for example /xlatch recover oqto-links.", "error");
			return;
		}
		if (boundSlot || connecting) {
			ctx.ui.notify("Disconnect this session with /xlatch off before recovering another slot.", "error");
			return;
		}
		const confirmed = await ctx.ui.confirm(
			"Recover xlatch slot?",
			`Reconnect “${slot}” to this session? Only a missing or refused private socket can be reclaimed. A reachable listener or uncertain connection will be left untouched.`
		);
		if (!confirmed) return;
		try {
			fs.mkdirSync(SLOT_DIR, { recursive: true, mode: 0o700 });
			await recoverSocket(slotSocket(slot));
			ctx.ui.notify(await claim(slot, ctx), "info");
		} catch (error) {
			ctx.ui.notify(`xlatch recovery failed: ${errorMessage(error)}`, "error");
		}
	}

	async function recoverMenu(ctx: ExtensionCommandContext, unreachable: string[]): Promise<void> {
		const slot = await ctx.ui.select("Recover an unreachable slot", [...unreachable, "Cancel"]);
		if (slot && slot !== "Cancel") await recover(slot, ctx);
	}

	async function slotMenu(ctx: ExtensionCommandContext, pruned: string[]): Promise<void> {
		const choice = await ctx.ui.select("xlatch", [
			"Retrieve from Save for Later",
			boundSlot ? `Disconnect  (currently "${boundSlot}")` : "Connect this session to a slot",
			"Status",
			...(!boundSlot && pruned.length ? ["Recover unreachable slot"] : []),
			"Cancel",
		]);
		if (!choice || choice === "Cancel") return;
		if (choice === "Retrieve from Save for Later") return openLater(ctx);
		if (choice === "Status") return showStatus(ctx, pruned);
		if (choice === "Recover unreachable slot") return recoverMenu(ctx, pruned);
		if (choice.startsWith("Disconnect")) return disconnect(ctx);

		const slot = await ctx.ui.input("Slot name", "e.g. govnr");
		if (slot?.trim()) await connectTo(slot.trim(), ctx);
	}

	async function showStatus(ctx: ExtensionCommandContext, unavailable: string[]): Promise<void> {
		await checkHealth();
		const others = Object.entries(readClaims()).filter(([s]) => s !== boundSlot);
		const stale = await staleRegistrations();
		const lines = [
			boundSlot
				? `This session: ${healthy ? "connected" : "OFFLINE"} to "${boundSlot}" (${received} received)`
				: "This session: not connected",
			others.length
				? `Other registered slots: ${others.map(([s, c]) => `${s} (pid ${c.pid})`).join(", ")}`
				: "Other registered slots: none",
			...(unavailable.length
				? [`Unreachable slots: ${unavailable.join(", ")}`, ...unavailable.map((slot) => `Recover here: /xlatch recover ${slot}`)]
				: []),
			...(stale.length
				? [
						"",
						`Stale registrations (adapter changed since approval): ${stale.join(", ")}`,
						"Reconnect that slot to re-register it.",
					]
				: []),
			"",
			"Run `xlatch list` to see action status (pending/active).",
		];
		ctx.ui.notify(lines.join("\n"), "info");
	}

	async function openLater(ctx: ExtensionCommandContext, requested?: string): Promise<void> {
		try {
			const items = await laterList();
			if (items.length === 0) {
				ctx.ui.notify("Nothing is saved for later.", "info");
				return;
			}
			let item = requested ? items.find((candidate) => candidate.id === requested) : undefined;
			if (!item) {
				const choices = items.map((candidate, index) => `${index + 1}. ${candidate.label}`);
				const selected = await ctx.ui.select("Saved for later", [...choices, "Cancel"]);
				if (!selected || selected === "Cancel") return;
				item = items[choices.indexOf(selected)];
			}
			if (!item) throw new Error("That saved item is no longer available.");
			const content = await laterRead(item.id);
			if (["queued", "running"].includes(content.item.preparation?.status ?? "")) {
				ctx.ui.notify(
					`“${item.label}” is still being prepared by ${content.item.preparation?.capability_id}. Try again shortly.`,
					"info"
				);
				return;
			}
			pi.sendUserMessage(formatParkedContent(content), { deliverAs: "followUp" });
			await laterRemove(item.id);
			ctx.ui.notify(`Retrieved “${item.label}” from Save for Later.`, "info");
		} catch (error) {
			ctx.ui.notify(`Could not retrieve saved content: ${errorMessage(error)}`, "error");
		}
	}

	function laterRequestFrom(arg: string): string | null {
		if (arg === "later") return "";
		if (arg.startsWith("later ")) return arg.slice("later".length).trim();
		return null;
	}

	pi.registerTool({
		name: "xlatch_later",
		label: "xlatch Save for Later",
		outputSchema: laterOutputSchema,
		description:
			"List, read, or remove content parked in xlatch Save for Later. This works without connecting the current Pi session to an xlatch live-share slot. Read is non-destructive; remove only after the content has been handled.",
		parameters: Type.Object({
			action: Type.Optional(Type.String({ enum: ["list", "read", "remove"], default: "list" })),
			id: Type.Optional(Type.String({ description: "Parked item id, required for read or remove" })),
		}),
		async execute(_toolCallId, params, signal): Promise<import("@earendil-works/pi-coding-agent").AgentToolResult<unknown>> {
			try {
				const action = params.action ?? "list";
				if (action === "list") {
					signal?.throwIfAborted();
					const all = await laterList(signal);
					const result = listOutput(all);
					const { items, truncated } = result;
					return {
						content: [
							{ type: "text" as const, text: formatParkedList(items) + (truncated ? "\n[Truncated list/metadata.]" : "") },
						],
						details: null,
						structuredContent: result,
					};
				}
				const id = params.id?.trim();
				if (!id) throw new Error(`id is required for ${action}`);
				if (action === "read") {
					signal?.throwIfAborted();
					const result = readOutput(await laterRead(id, signal));
					return {
						content: [{ type: "text" as const, text: result.text + (result.truncated ? "\n[Truncated content.]" : "") }],
						details: null,
						structuredContent: result,
					};
				}
				signal?.throwIfAborted();
				await laterRemove(id, signal);
				return {
					content: [{ type: "text" as const, text: `Removed parked item ${id}.` }],
					details: null,
					structuredContent: { ok: true, action, id, removed: true },
				};
			} catch (error) {
				return {
					content: [{ type: "text" as const, text: errorMessage(error).slice(0, 1600) }],
					isError: true as const,
					details: null,
					structuredContent: {
						ok: false,
						action: params.action ?? "list",
						error: { code: signal?.aborted ? "aborted" : "xlatch_failed", message: errorMessage(error).slice(0, 1600) },
					},
				};
			}
		},
	});

	pi.registerCommand("xlatch", {
		description: "Connect this session for live shares, or retrieve content saved for later.",
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const arg = (args ?? "").trim();
			const laterRequest = laterRequestFrom(arg);
			if (laterRequest !== null) {
				const requested = laterRequest || undefined;
				return openLater(ctx, requested);
			}

			if (arg.startsWith("recover ")) return recover(arg.slice(8).trim(), ctx);
			if (arg === "recover") return recoverMenu(ctx, await unavailableSlots(boundSlot));

			// Direct forms: /xlatch <slot> | /xlatch off
			if (arg === "off" || arg === "disconnect") return disconnect(ctx);
			if (arg && arg !== "status" && arg !== "connect") return connectTo(arg, ctx);

			const pruned = await unavailableSlots(boundSlot);
			if (arg === "status") return showStatus(ctx, pruned);
			return slotMenu(ctx, pruned);
		},
	});
}
