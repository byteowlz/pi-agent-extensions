/**
 * pi-session-tools — route-aware tools: delegate a task to a new pi subagent
 * in a fresh herdr tab, and fork the current session into its own named tab.
 *
 * The current agent calls the `subagent` tool (action=spawn); the user stays in
 * control through a config file (kill switch, model allowlist, allowance) plus
 * per-session settings (allow mode, auto decision, timeout, allowance):
 *
 *   ~/.pi/agent/subagent-config.json
 *
 *   {
 *     "enabled": true,              // kill switch: false = model cannot spawn at all
 *     "requireConfirmation": true,  // legacy: true = confirm (mapped to allowMode confirm)
 *     "allowedModels": [],          // glob patterns (e.g. "openai/*", "localvm/*"); [] = all allowed
 *     "maxSubagents": 3             // default max concurrent subagents per session; 0 = unlimited
 *     "allowMode": "confirm",       // per-session default: "confirm" | "auto" | "timeout"
 *     "autoDecision": "deny",       // when allowMode=timeout and nobody answers: "allow" | "deny"
 *     "confirmTimeoutMs": 60000,    // bounded wait for confirm/timeout prompts (0 = indefinitely);
 *                                    //   confirm mode auto-denies on expiry — never auto-approves
 *     "loadouts": {}                // named presets: array of patterns OR { models, mode?, max?, kinds? }
 *     //   { "local": ["rtx6000/deepseek"],
 *     //     "smart": { models: ["openai-codex/gpt-6.1-sol"], mode: "auto", max: 3, kinds: ["pi"] } }
 *   }
 *
 * Per-session settings (allow mode, auto decision, timeout, allowance and the
 * list of spawned subagents) live in a state file keyed by the pi session id:
 *
 *   ~/.pi/agent/subagent-state/<sessionId>.json
 *
 * A session's allowlist / subagent allowance is scoped to that session only:
 * other sessions never count against it, and settings survive a resume/reload.
 *
 * Commands:
 *   /subagent status                  show config + per-session state + active subagents
 *   /subagent on|off                  enable/disable model-initiated spawning
 *   /subagent mode <auto|confirm|timeout>   set this session's allow mode
 *   /subagent decide <allow|deny>     set what a timed prompt does when it times out
 *   /subagent timeout <ms>            set the timed prompt's auto-decide delay
 *   /subagent max <n>                 set this session's concurrent allowance (0 = unlimited)
 *   /subagent list                    list subagents this session spawned + status
 *   /subagent close <name>            close a subagent's tab (kills it)
 *   /subagent reset <name> [task]     interrupt a subagent and (optionally) re-prompt it
 *   /subagent models                  open the interactive provider/model picker
 *   /subagent models add <glob>       allow a model pattern (repeatable)
 *   /subagent models remove <glob>    remove an allowlisted pattern
 *   /subagent models list             show allowlist + loadouts
 *   /subagent models clear            empty the allowlist (allow all)
 *   /subagent models loadout save <name>   save current allowlist as a named loadout
 *   /subagent models loadout load <name>   apply a loadout to the allowlist
 *   /subagent models loadout delete <name>
 *   /subagent models loadout list
 *   /side [label] [--model M] txt     Fork the CURRENT session into a new named
 *                                     tab (like Claude /btw or Codex /side, own tab)
 *   /btw ...                          alias for /side
 *
 * Session semantics: pi is single-writer per session file (loaded once at
 * startup; appended to; no reload/lock). Two TUIs on the SAME file do NOT
 * auto-branch — they diverge and collide. To steer a copy in a new direction
 * in its own tab, /side forks the current session into a NEW file
 * (pi --fork <file>) whose header records the parent, then opens pi there.
 *
 * Spawns via the herdr CLI (the documented automation path; herdr itself is
 * socket-backed via HERDR_SOCKET_PATH): tab create -> agent start -> prompt.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	Editor,
	type EditorTheme,
	Input,
	Key,
	fuzzyFilter,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { buildSubagentSessionName, stripReadableIdSuffix } from "../pi-auto-rename/index.js";
import { STATUS_QUERY, type StatusQuery } from "../pi-introspection/contributions.js";
import type { PolicyApplyOperation, PolicyApplyResult } from "../runtime-interactions/interaction-port.js";
import { PrivateUiFlow } from "../runtime-interactions/private-ui-flow.js";
import type { PrivateUiEvents } from "../runtime-interactions/private-ui.js";
import type { RuntimePermissionPolicy } from "../runtime-interactions/protocol/runtime-interactions/v1/RuntimePermissionPolicy.js";
import { serveSubagentPolicy } from "../runtime-interactions/subagent-policy.js";
import { openTmuxSide, resolveRoute, subagentSshEnvArgs } from "./backend.js";
import {
	CAPTAIN_ENTRY_TYPE,
	type CaptainClaim,
	type ProjectSession,
	clearClaim,
	formatCaptainStatus,
	judgeClaim,
	parseAgentList,
	projectSessions,
	readCaptainEntry,
	readClaim,
	summarizeCaptain,
	writeClaim,
} from "./captain.js";
import { type WorkPhase, type WorkSnapshot, continuationStatus, pendingWake } from "./continuation.js";
import {
	type Delegation,
	createLaunchDelegation,
	isNativeSessionId,
	parseDelegation,
	writeRelationProjection,
} from "./delegation.js";
import { herdrKinds, nativeHandoffArgs, resolveHandoffLaunchModel } from "./handoff-target.js";
import { registerHandoff } from "./handoff.js";
import { isLiveSession, shouldReconnect } from "./lifecycle.js";
import { fitEntries, fitText } from "./output-budget.js";
import { subagentOutputSchema, subagentResult } from "./output.js";
import { allowedBy } from "./policy.js";
import { forkBoundaryMessage, sideLaunch } from "./side-launch.js";
import { type SpawnDecision, relaySpawnApproval } from "./spawn-relay.js";
import {
	type PolicyInputs,
	type PolicyValues,
	acceptedKinds,
	applyChanges,
	project,
	revision,
	widenings,
} from "./subagent-policy.js";
import { subagentTaskPrompt } from "./subagent-prompt.js";

/** A named subagent profile: model allowlist plus optional mode/cap/kind. */
export interface PresetLoadout {
	/** Allowlist patterns ("provider/id" or globs). Empty = all models allowed. */
	models: string[];
	/** Optional allow mode this preset pins the session to. */
	mode?: AllowMode;
	/** Optional concurrent-subagent cap this preset pins the session to. */
	max?: number;
	/** Optional set of herdr agent kinds this preset allows spawn. */
	kinds?: string[];
}
/** A loadout may be a plain pattern array (legacy) or a full preset object. */
export type LoadoutDef = string[] | PresetLoadout;

function isPresetObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Normalize a loadout (pattern array or preset object) to a full preset. */
export function normalizeLoadout(def: LoadoutDef): PresetLoadout {
	if (Array.isArray(def)) return { models: def };
	return { models: def.models ?? [], mode: def.mode, max: def.max, kinds: def.kinds };
}

/** True if the preset carries any useful setting (else it is empty/ignored). */
export function loadoutHasContent(def: PresetLoadout): boolean {
	return def.models.length > 0 || def.mode !== undefined || def.max !== undefined || def.kinds !== undefined;
}

/** Human description of a preset for notify/status output. */
function describePreset(def: PresetLoadout): string {
	const parts: string[] = [def.models.length ? def.models.join(", ") : "(all models)"];
	if (def.mode) parts.push(`mode=${def.mode}`);
	if (def.max !== undefined) parts.push(`max=${def.max}`);
	if (def.kinds) parts.push(`kinds=${def.kinds.join(",")}`);
	return parts.join(" · ");
}

function stringArray(v: unknown): string[] | undefined {
	return Array.isArray(v) ? v.filter((p) => typeof p === "string") : undefined;
}

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// herdr blocked-state reporting (best-effort; only inside a herdr pane)
// ---------------------------------------------------------------------------

const HERDR_SOURCE = "pi-session-tools";
let herdrSeq = 0;

function herdrReport(state: "blocked" | "working", message?: string): void {
	const pane = process.env.HERDR_PANE_ID;
	if (process.env.HERDR_ENV !== "1" || !pane) return;
	herdrSeq += 1;
	const args = [
		"pane",
		"report-agent",
		pane,
		"--source",
		HERDR_SOURCE,
		"--agent",
		"pi",
		"--state",
		state,
		"--seq",
		String(herdrSeq),
	];
	if (message) args.push("--message", message);
	execFile("herdr", args, () => {}); // fire-and-forget
}

/** Hand lifecycle authority back to herdr's own detection after a prompt. */
function herdrRelease(): void {
	const pane = process.env.HERDR_PANE_ID;
	if (process.env.HERDR_ENV !== "1" || !pane) return;
	execFile("herdr", ["pane", "release-agent", pane, "--source", HERDR_SOURCE, "--agent", "pi"], () => {});
}

const CONFIG_PATH = path.join(os.homedir(), ".pi", "agent", "subagent-config.json");
const STATE_DIR = path.join(os.homedir(), ".pi", "agent", "subagent-state");
const HISTORY_PATH = path.join(os.homedir(), ".pi", "agent", "subagent-history.jsonl"); // durable, append-only ledger
const NAME_PREFIX = "sub-"; // agent names must match [a-z][a-z0-9_-]{0,31}
const POLL_INTERVAL_MS = 4000;

// gvnr event-log emission (best-effort, non-fatal). Set GVNR_EVENT_URL + GVNR_TOKEN
// to forward closure/completion records to the gvnr fleet-intake audit log.
const GVNR_EVENT_URL = process.env.GVNR_EVENT_URL ?? "";
const GVNR_TOKEN = process.env.GVNR_TOKEN ?? "";

type SubagentOutcome = "done" | "closed" | "error" | "unknown";

type AllowMode = "confirm" | "auto" | "timeout";
type AutoDecision = "allow" | "deny";

interface SubagentConfig {
	enabled: boolean;
	requireConfirmation: boolean;
	allowedModels: string[];
	allowedKinds: string[];
	maxSubagents: number;
	allowMode: AllowMode;
	autoDecision: AutoDecision;
	confirmTimeoutMs: number;
	loadouts: Record<string, LoadoutDef>;
	/** Herdr tab label: "title" drops the readable id, "session" reuses the full session name. */
	tabLabelStyle: TabLabelStyle;
	/** Path to the byteowlz model catalog (metadata + loadouts + policy). */
	catalogPath?: string;
}

type TabLabelStyle = "title" | "session";

function asTabLabelStyle(v: unknown): TabLabelStyle | undefined {
	return v === "title" || v === "session" ? v : undefined;
}

const DEFAULT_CONFIG: SubagentConfig = {
	enabled: true,
	requireConfirmation: true,
	allowedModels: [],
	allowedKinds: ["pi"],
	maxSubagents: 3,
	allowMode: "confirm",
	autoDecision: "deny",
	confirmTimeoutMs: 60_000,
	loadouts: {},
	tabLabelStyle: "title",
	catalogPath: path.join(os.homedir(), ".pi", "agent", "model-catalog.json"),
};

function asAllowMode(v: unknown): AllowMode | undefined {
	return v === "confirm" || v === "auto" || v === "timeout" ? v : undefined;
}

function asAutoDecision(v: unknown): AutoDecision | undefined {
	return v === "allow" || v === "deny" ? v : undefined;
}

function loadConfig(): SubagentConfig {
	try {
		if (fs.existsSync(CONFIG_PATH)) {
			const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Partial<SubagentConfig>;
			const allowMode = asAllowMode(raw.allowMode) ?? (raw.requireConfirmation === false ? "auto" : "confirm");
			const loadouts: Record<string, LoadoutDef> = {};
			if (raw.loadouts && typeof raw.loadouts === "object") {
				for (const [k, v] of Object.entries(raw.loadouts)) {
					if (Array.isArray(v)) {
						loadouts[k] = v.filter((p) => typeof p === "string");
					} else if (isPresetObject(v)) {
						const models = stringArray(v.models) ?? [];
						const mode = asAllowMode(v.mode);
						const max = typeof v.max === "number" && v.max >= 0 ? Math.floor(v.max) : undefined;
						const kinds = stringArray(v.kinds);
						loadouts[k] = { models, mode, max, kinds };
					}
				}
			}
			return {
				enabled: raw.enabled ?? DEFAULT_CONFIG.enabled,
				requireConfirmation: raw.requireConfirmation ?? DEFAULT_CONFIG.requireConfirmation,
				allowedModels: Array.isArray(raw.allowedModels) ? raw.allowedModels.filter((p) => typeof p === "string") : [],
				allowedKinds: Array.isArray(raw.allowedKinds)
					? raw.allowedKinds.filter((p) => typeof p === "string")
					: DEFAULT_CONFIG.allowedKinds,
				maxSubagents: typeof raw.maxSubagents === "number" ? raw.maxSubagents : DEFAULT_CONFIG.maxSubagents,
				allowMode,
				autoDecision: asAutoDecision(raw.autoDecision) ?? DEFAULT_CONFIG.autoDecision,
				confirmTimeoutMs: normalizeConfirmTimeoutMs(
					typeof raw.confirmTimeoutMs === "number" ? raw.confirmTimeoutMs : DEFAULT_CONFIG.confirmTimeoutMs
				),
				loadouts,
				tabLabelStyle: asTabLabelStyle(raw.tabLabelStyle) ?? DEFAULT_CONFIG.tabLabelStyle,
				catalogPath: typeof raw.catalogPath === "string" ? raw.catalogPath : DEFAULT_CONFIG.catalogPath,
			};
		}
	} catch {
		// fall through to defaults on a corrupt file
	}
	return { ...DEFAULT_CONFIG };
}

function saveConfig(config: SubagentConfig): void {
	try {
		fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
		fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
	} catch {
		// non-fatal: config still applies for this process
	}
}

// --- Model catalog (byteowlz metadata + loadouts + policy) ------------

interface CatalogModelEntry {
	id: string;
	provider: string;
	label?: string;
	dataResidency?: "local" | "internal" | "azure" | "external";
	zdr?: boolean;
	costType?: "free" | "subscription" | "per-token";
	spawnKind?: string;
	tags: string[];
}

interface CatalogLoadout {
	match?: "any" | "all";
	tags: string[];
	excludeTags?: string[];
	description?: string;
}

interface ModelCatalog {
	version?: number;
	policy?: { defaultKind?: string; defaultLoadout?: string; defaultAllowMode?: string };
	providers?: Record<string, { dataResidency?: string; note?: string }>;
	models?: CatalogModelEntry[];
	loadouts?: Record<string, CatalogLoadout>;
}

const CATALOG_LOCAL_NAMES = ["model-catalog.json"];

function resolveCatalogPath(catalogPath: string | undefined): string {
	if (!catalogPath) return DEFAULT_CONFIG.catalogPath!;
	if (catalogPath.startsWith("~")) return path.join(os.homedir(), catalogPath.slice(1));
	return catalogPath;
}

function loadCatalogFile(p: string): ModelCatalog | null {
	try {
		if (!p || !fs.existsSync(p)) return null;
		return JSON.parse(fs.readFileSync(p, "utf8")) as ModelCatalog;
	} catch {
		return null;
	}
}

/**
 * Load the model catalog with layering (most-specific wins):
 * global catalogPath -> <cwd>/.pi/model-catalog.json -> <cwd>/model-catalog.json.
 * "models" merge by id; "loadouts"/"policy"/"providers" override by key.
 */
export function loadCatalog(cwd: string | undefined, basePath?: string): ModelCatalog {
	const merged: ModelCatalog = { version: 1, models: [], providers: {}, loadouts: {} };
	const apply = (c: ModelCatalog | null) => {
		if (!c) return;
		merged.version = c.version ?? merged.version;
		if (c.policy) merged.policy = { ...merged.policy, ...c.policy };
		if (c.providers) merged.providers = { ...merged.providers, ...c.providers };
		if (c.loadouts) merged.loadouts = { ...merged.loadouts, ...c.loadouts };
		if (Array.isArray(c.models)) {
			const byId = new Map((merged.models ?? []).map((m) => [m.id, m]));
			for (const m of c.models) byId.set(m.id, m);
			merged.models = [...byId.values()];
		}
	};

	apply(loadCatalogFile(basePath ?? resolveCatalogPath(loadConfig().catalogPath)));
	if (cwd) {
		for (const name of CATALOG_LOCAL_NAMES) {
			apply(loadCatalogFile(path.join(cwd, ".pi", name)));
			apply(loadCatalogFile(path.join(cwd, name)));
		}
	}
	return merged;
}

/** Resolve a loadout to the set of model ids it selects. */
export function resolveLoadoutModelIds(catalog: ModelCatalog, loadoutName: string): string[] {
	const loadout = catalog.loadouts?.[loadoutName];
	if (!loadout) return [];
	const tags = loadout.tags ?? [];
	const exclude = loadout.excludeTags ?? [];
	const matchAll = loadout.match === "all";
	return (catalog.models ?? [])
		.filter((m) => (matchAll ? tags.every((t) => m.tags?.includes(t)) : tags.some((t) => m.tags?.includes(t))))
		.filter((m) => !exclude.some((t) => m.tags?.includes(t)))
		.map((m) => m.id);
}

export interface CatalogDeriveResult {
	/** New entries to append to the catalog file. */
	added: CatalogModelEntry[];
	/** Scoped models already present in the catalog. */
	existingCount: number;
	/** Allowlist patterns that matched no registry model. */
	unmatched: string[];
}

/**
 * Derive catalog model entries from the scoped (allowlisted) registry models:
 * every registry model matching an allowlist pattern that is not already in
 * the catalog becomes a stub entry (label from the registry, optional tags).
 * Existing catalog entries are never modified.
 */
export function deriveCatalogEntries(
	catalog: ModelCatalog,
	registry: ModelInfo[],
	patterns: string[],
	tags: string[]
): CatalogDeriveResult {
	const known = new Set((catalog.models ?? []).map((m) => `${m.provider}/${m.id}`));
	const matchedPatterns = new Set<string>();
	const added: CatalogModelEntry[] = [];
	let existingCount = 0;
	for (const m of registry) {
		const full = `${m.provider}/${m.id}`;
		if (!allowedBy(patterns, full)) continue;
		for (const p of patterns) {
			if (allowedBy([p], full)) matchedPatterns.add(p);
		}
		if (known.has(full)) {
			existingCount++;
			continue;
		}
		added.push({ id: m.id, provider: m.provider, label: m.name, tags: [...tags] });
	}
	return { added, existingCount, unmatched: patterns.filter((p) => !matchedPatterns.has(p)) };
}

/** Return the spawn kinds a loadout allows (from its models' spawnKind). */
export function resolveLoadoutKinds(catalog: ModelCatalog, loadoutName: string): string[] {
	const ids = new Set(resolveLoadoutModelIds(catalog, loadoutName));
	const kinds = new Set<string>();
	for (const m of catalog.models ?? []) {
		if (ids.has(m.id) && m.spawnKind) kinds.add(m.spawnKind);
	}
	return [...kinds];
}

/** Build a compact, agent-facing compute/cost/privacy digest. */
export function buildCatalogDigest(catalog: ModelCatalog): string {
	if (!catalog.models?.length) return "";
	const lines: string[] = [];
	const byResidency = new Map<string, CatalogModelEntry[]>();
	for (const m of catalog.models) {
		const r = m.dataResidency ?? "unknown";
		byResidency.set(r, [...(byResidency.get(r) ?? []), m]);
	}
	for (const [res, ms] of byResidency) {
		const labels = ms.map((m) => m.label ?? m.id).join(", ");
		lines.push(`- ${res}: ${labels}`);
	}
	if (catalog.loadouts) {
		const lo = Object.keys(catalog.loadouts);
		if (lo.length) lines.push(`Loadouts: ${lo.join(", ")}`);
	}
	return lines.join("\n");
}

// --- Per-session state ------------------------------------------------

interface TrackedSubagent {
	name: string;
	paneId: string;
	tabId?: string;
	model: string;
	kind?: string;
	label: string;
	cwd: string;
	spawnedAt: number;
	status?: string; // observed lifecycle, including waiting while a continuation is pending
	awaitingContinuation?: boolean; // wake removal alone is not completion
	done?: boolean; // observed done; completion notification sent
	notified?: boolean; // completion notification dispatched
	gone?: boolean; // tab closed / agent no longer listed
	endedAt?: number; // when the agent finished or was closed
	outcome?: SubagentOutcome; // durable terminal state (done/closed/error/unknown)
	/** Original launch receipt: confirmed native parent/child Session ids. */
	delegation?: Delegation;
}

interface SubagentHistoryEntry {
	name: string;
	label: string;
	paneId?: string;
	tabId?: string;
	model: string;
	cwd: string;
	spawnedAt: number;
	endedAt: number;
	outcome: SubagentOutcome;
	statusFinal?: string;
	workspaceId?: string;
	agentAddress?: string; // AGENT_CTX_AGENT_ADDRESS provenance
	/** Original launch receipt, carried through to the finished ledger. */
	delegation?: Delegation;
}

interface SessionState {
	sessionId: string;
	work?: WorkSnapshot;
	allowMode?: AllowMode;
	autoDecision?: AutoDecision;
	confirmTimeoutMs?: number;
	maxSubagents?: number;
	subagents: Record<string, TrackedSubagent>;
	/** Durable append-only ledger of finished/closed subagents this session spawned. */
	history?: SubagentHistoryEntry[];
	/** This session's active model allowlist (overrides the global default while set). */
	allowlist?: string[];
	/** Local (per-session) named loadouts. */
	loadouts?: Record<string, LoadoutDef>;
	/** Whether this session may use global loadouts. Default true. */
	allowGlobalLoadouts?: boolean;
	/** This session's allowed herdr agent kinds (overrides config.allowedKinds when set). */
	allowedKinds?: string[];
	/** Loadout name this session is pinned to (resolved local-first, then global if allowed). */
	forceLoadout?: string;
}

const workInstance = randomUUID();
let currentSessionId: string | null = null;
let currentSessionFile: string | null = null;
let currentState: SessionState | null = null;
let notifyTimer: ReturnType<typeof setInterval> | null = null;

function sessionIdOf(ctx: ExtensionContext): string | null {
	try {
		return ctx.sessionManager.getSessionId() ?? null;
	} catch {
		return null;
	}
}

function stateFilePath(sessionId: string): string {
	const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "-");
	return path.join(STATE_DIR, `${safe}.json`);
}

function loadSessionState(ctx: ExtensionContext): void {
	const id = sessionIdOf(ctx);
	currentSessionId = id;
	currentSessionFile = sessionFileOf(ctx);
	if (!id) {
		currentState = { sessionId: "ephemeral", subagents: {} };
		return;
	}
	try {
		if (fs.existsSync(stateFilePath(id))) {
			const raw = JSON.parse(fs.readFileSync(stateFilePath(id), "utf8")) as Partial<SessionState>;
			currentState = {
				sessionId: id,
				...(raw as object),
				subagents: sanitizeTrackedDelegations((raw.subagents as Record<string, TrackedSubagent>) ?? {}),
				...(Array.isArray(raw.history) ? { history: raw.history.map(sanitizeHistoryDelegation) } : {}),
			};
			return;
		}
	} catch {
		// fall through
	}
	currentState = { sessionId: id, subagents: {} };
}

function persistState(): void {
	if (!currentState || !currentSessionId) return; // ephemeral: in-memory only
	try {
		fs.mkdirSync(STATE_DIR, { recursive: true });
		fs.writeFileSync(stateFilePath(currentSessionId), JSON.stringify(currentState, null, 2));
	} catch {
		// non-fatal
	}
	projectRelations();
}

function publishOwnWork(phase: WorkPhase): void {
	if (!currentState || !currentSessionId || !isNativeSessionId(currentSessionId)) return;
	currentState.work = { version: 1, sessionId: currentSessionId, instance: workInstance, pid: process.pid, phase };
	persistState();
}

function ensureSessionState(ctx: ExtensionContext): void {
	const id = sessionIdOf(ctx);
	if (!currentState || currentSessionId !== id) loadSessionState(ctx);
	else currentSessionFile = currentSessionFile ?? sessionFileOf(ctx);
}

function trackSubagent(ctx: ExtensionContext, t: TrackedSubagent): void {
	ensureSessionState(ctx);
	if (currentState) currentState.subagents[t.name] = t;
	persistState();
}

/** The Session file Pi is persisting for this process, if it exists yet. */
function sessionFileOf(ctx: ExtensionContext): string | null {
	try {
		return ctx.sessionManager.getSessionFile() ?? null;
	} catch {
		return null;
	}
}

/**
 * A persisted delegation object is only kept when it still validates; a legacy
 * record has none, and a malformed one is dropped rather than trusted. Neither
 * case invents an edge or rewrites a different Session's author.
 */
function sanitizeTrackedDelegations(tracked: Record<string, TrackedSubagent>): Record<string, TrackedSubagent> {
	const clean: Record<string, TrackedSubagent> = {};
	for (const [name, record] of Object.entries(tracked)) {
		const delegation = record?.delegation ? parseDelegation(record.delegation) : undefined;
		clean[name] = delegation ? { ...record, delegation } : { ...record, delegation: undefined };
	}
	return clean;
}

function sanitizeHistoryDelegation(entry: SubagentHistoryEntry): SubagentHistoryEntry {
	const delegation = entry?.delegation ? parseDelegation(entry.delegation) : undefined;
	return { ...entry, delegation };
}

/** Every confirmed delegation edge this Session owns, from tracking and history. */
function sessionDelegations(): Delegation[] {
	const edges: Delegation[] = [];
	for (const record of Object.values(currentState?.subagents ?? {})) {
		const edge = record?.delegation ? parseDelegation(record.delegation) : undefined;
		if (edge) edges.push(edge);
	}
	for (const entry of currentState?.history ?? []) {
		const edge = entry?.delegation ? parseDelegation(entry.delegation) : undefined;
		if (edge) edges.push(edge);
	}
	return edges;
}

/**
 * Refresh the optional identity-only projection beside this Session's exact
 * JSONL. Never writes when the parent file is unknown or does not carry this
 * Session's id, so a projection cannot describe another Session, and never
 * reads anything besides its own canonical ledger.
 */
let projectionIssue: string | null = null;

function projectRelations(): void {
	if (!currentSessionId || !currentSessionFile) return;
	const result = writeRelationProjection({
		sessionFile: currentSessionFile,
		parentSessionId: currentSessionId,
		relations: sessionDelegations(),
	});
	// Failures are never swallowed: the operator sees them, and any successful
	// outcome (written, removed, empty, unchanged) clears a previous warning.
	projectionIssue = result.ok ? null : `delegation projection ${result.reason}: ${result.path ?? "no path"}`;
}

/** Hard upper bound for how long any spawn confirmation may wait. */
const CONFIRM_WAIT_CEILING_MS = 3_600_000;

function normalizeConfirmTimeoutMs(value: number): number {
	if (!Number.isFinite(value) || value < 0) return DEFAULT_CONFIG.confirmTimeoutMs;
	return Math.min(Math.floor(value), CONFIRM_WAIT_CEILING_MS);
}

function sessionAllowMode(config: SubagentConfig): AllowMode {
	return currentState?.allowMode ?? config.allowMode;
}
function sessionAutoDecision(config: SubagentConfig): AutoDecision {
	return currentState?.autoDecision ?? config.autoDecision;
}
function sessionConfirmTimeout(config: SubagentConfig): number {
	return normalizeConfirmTimeoutMs(currentState?.confirmTimeoutMs ?? config.confirmTimeoutMs);
}
function sessionMaxSubagents(config: SubagentConfig): number {
	return currentState?.maxSubagents ?? config.maxSubagents;
}

function isInHerdr(): boolean {
	return process.env.HERDR_ENV === "1" && !!process.env.HERDR_SOCKET_PATH;
}

async function herdr(args: string[], opts?: { timeout?: number; signal?: AbortSignal }): Promise<any> {
	const route = await resolveRoute(process.env, undefined, opts?.signal);
	if (!route.ready || route.owner !== "herdr") throw new Error(route.reason);
	const { stdout } = await execFileAsync("herdr", args, {
		maxBuffer: 8 * 1024 * 1024,
		timeout: 30_000,
		killSignal: "SIGKILL",
		...opts,
	});
	const text = stdout.trim();
	if (!text) return {};
	try {
		return JSON.parse(text);
	} catch {
		return { result: undefined, raw: text };
	}
}

/** Run `herdr <args>` and return the raw stdout as a string, without JSON parsing. */
async function herdrRaw(args: string[], opts?: { timeout?: number }): Promise<string> {
	const route = await resolveRoute(process.env);
	if (!route.ready || route.owner !== "herdr") throw new Error(route.reason);
	const { stdout } = await execFileAsync("herdr", args, { maxBuffer: 16 * 1024 * 1024, ...opts });
	return stdout;
}

/** True when a failed `herdr agent start` was rejected because the target pane's
 * shell was not yet at an interactive prompt (`agent_pane_busy`). A freshly
 * created tab's shell can take a moment (slow rc files, load) to get there. */
export function isPaneBusyError(err: unknown): boolean {
	if (!err) return false;
	const e = err as Error & { stderr?: string; message?: string };
	const text = `${e.message ?? ""}\n${e.stderr ?? ""}`;
	return /agent_pane_busy/.test(text);
}

/**
 * Exact launch confirmation: herdr must report the agent name we asked for, and
 * a returned pane id must be the pane we targeted. A missing, malformed, empty
 * or differently-identified response is NOT a confirmation - it is an unknown
 * outcome, so no spawned claim and no delegation edge may follow from it.
 */
export function isConfirmedAgentStart(response: unknown, expectedName: string, expectedPaneId: string): boolean {
	if (!response || typeof response !== "object") return false;
	const envelope = response as { error?: unknown; result?: { agent?: { name?: unknown; pane_id?: unknown } } };
	if (envelope.error) return false;
	const agent = envelope.result?.agent;
	if (!agent || agent.name !== expectedName) return false;
	if (typeof agent.pane_id === "string" && agent.pane_id !== expectedPaneId) return false;
	return true;
}

const AGENT_START_ATTEMPTS = 4;
const AGENT_START_BACKOFF_MS = 500;

/** `herdr agent start` with bounded retries: a freshly created tab's root pane
 * is only startable once its shell sits at an interactive prompt, and herdr
 * rejects too-early attempts with `agent_pane_busy`. Retries only that error
 * (400/800/1600ms backoff); anything else fails immediately. */
async function startAgentWithRetry(
	args: string[],
	attempts = AGENT_START_ATTEMPTS,
	activity?: { signal?: AbortSignal; assertActive: () => void }
): Promise<any> {
	let lastErr: unknown;
	for (let attempt = 0; attempt < attempts; attempt++) {
		activity?.assertActive();
		if (attempt > 0) {
			await delay(AGENT_START_BACKOFF_MS * 2 ** (attempt - 1), undefined, { signal: activity?.signal });
		}
		activity?.assertActive();
		try {
			return await herdr(args, { signal: activity?.signal });
		} catch (err) {
			activity?.assertActive();
			lastErr = err;
			if (!isPaneBusyError(err)) throw err;
		}
	}
	throw lastErr;
}

// --- Loadouts (global + per-session) & effective allowlist ------------

function sessionAllowGlobalLoadouts(): boolean {
	return currentState?.allowGlobalLoadouts !== false;
}

/** Resolve a loadout name to a full preset: local (per-session) first, then global if allowed. */
function resolveLoadout(name: string, config: SubagentConfig): PresetLoadout | undefined {
	const local = currentState?.loadouts?.[name];
	if (local !== undefined) {
		const def = normalizeLoadout(local);
		if (loadoutHasContent(def)) return def;
	}
	if (sessionAllowGlobalLoadouts() && config.loadouts?.[name] !== undefined) {
		const def = normalizeLoadout(config.loadouts[name]);
		if (loadoutHasContent(def)) return def;
	}
	return undefined;
}

/** This session's effective allowed herdr kinds (session override, else config). */
function sessionAllowedKinds(config: SubagentConfig): string[] {
	return currentState?.allowedKinds ?? config.allowedKinds;
}

/** Apply a full preset to the current session (allowlist + optional mode/max/kinds). Does not touch force. */
function applyPresetToSession(name: string, config: SubagentConfig): PresetLoadout | undefined {
	const def = resolveLoadout(name, config);
	if (!def) return undefined;
	if (!currentState) currentState = { sessionId: "ephemeral", subagents: {} };
	currentState.allowlist = [...def.models];
	if (def.mode !== undefined) {
		currentState.allowMode = def.mode;
		if (def.mode === "auto" && !config.enabled) {
			config.enabled = true;
			saveConfig(config);
		}
	}
	if (def.max !== undefined) currentState.maxSubagents = def.max;
	if (def.kinds !== undefined) currentState.allowedKinds = [...def.kinds];
	persistState();
	return def;
}

/** The effective allowlist this session uses for spawning, plus where it came from. */
function effectiveAllowlist(config: SubagentConfig): { patterns: string[]; source: string } {
	const force = currentState?.forceLoadout;
	if (force) {
		const def = resolveLoadout(force, config);
		if (def) return { patterns: def.models, source: `loadout:${force}` };
	}
	if (currentState?.allowlist !== undefined) return { patterns: currentState.allowlist, source: "session" };
	return { patterns: config.allowedModels, source: "global" };
}

/** Drop any force pin so an explicit edit takes effect. */
function clearForceLoadout(): void {
	if (currentState) currentState.forceLoadout = undefined;
}

/** Return this session's mutable allowlist, initialised from the effective one if not set. */
function ensureSessionAllowlist(config: SubagentConfig): string[] {
	if (!currentState) currentState = { sessionId: "ephemeral", subagents: {} };
	if (currentState.allowlist === undefined) {
		currentState.allowlist = effectiveAllowlist(config).patterns;
		currentState.forceLoadout = undefined;
		persistState();
	}
	return currentState.allowlist;
}

// --- Subagent lifecycle (count, monitor, notify) -----------------------

async function fetchAgentStatusMap(): Promise<Map<string, string>> {
	const state = currentState;
	const res = await herdr(["agent", "list"]);
	if (!Array.isArray(res?.result?.agents)) throw new Error("Herdr status inventory unavailable");
	const agents: unknown[] = res.result.agents;
	const map = new Map<string, string>();
	for (const a of agents) {
		if (!a || typeof a !== "object") continue;
		const { name, agent_status } = a as { name?: unknown; agent_status?: unknown };
		if (typeof name === "string")
			map.set(
				name,
				continuationStatus(typeof agent_status === "string" ? agent_status : "", state?.subagents[name], state?.sessionId ?? "")
			);
	}
	return map;
}

/**
 * Count subagents THIS session spawned that are still live and not finished.
 * Persisted per-session, so the allowance survives a resume/reload and is
 * never polluted by subagents another session (or another workspace) spawned.
 */
async function countSubagents(): Promise<number> {
	if (!currentState) return 0;
	const state = currentState;
	const names = Object.keys(state.subagents);
	if (names.length === 0) return 0;
	const statuses = await fetchAgentStatusMap();
	if (currentState !== state) return 0;
	let active = 0;
	for (const name of names) {
		const t = state.subagents[name];
		if (t.gone) continue;
		const status = statuses.get(name);
		if (status === undefined) continue; // not listed -> not occupying the cap
		if (status !== "done") active += 1;
	}
	return active;
}

function hasPendingSubagents(): boolean {
	if (!currentState) return false;
	return Object.values(currentState.subagents).some((t) => !t.done && !t.gone);
}

function stopNotifyTimer(): void {
	if (notifyTimer) {
		clearInterval(notifyTimer);
		notifyTimer = null;
	}
}

function startNotifyTimer(ctx: ExtensionContext): void {
	if (notifyTimer) return;
	if (!hasPendingSubagents()) return;
	notifyTimer = setInterval(() => pollSubagents(ctx), POLL_INTERVAL_MS);
}

export function notifyFinished(ctx: Pick<ExtensionContext, "ui">, t: Pick<TrackedSubagent, "name" | "label">): void {
	const name = fitText(t.name.replace(/[\p{Cc}\p{Cf}]/gu, "").trim(), 64);
	const label = typeof t.label === "string" ? fitText(t.label.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim(), 120) : "";
	const source = label ? `${label} (${name})` : name;
	try {
		ctx.ui.notify(`Subagent · ${source} — finished. See /subagent history.`, "info");
	} catch {
		// An unavailable notification surface must not prevent history recording.
	}
}

function applySubagentStatus(ctx: ExtensionContext, t: TrackedSubagent, status: string | undefined): boolean {
	if (t.done || t.gone) return false;
	if (status === undefined) {
		t.gone = true;
		recordOutcome(t, "closed", { statusFinal: t.status });
		return true;
	}
	const changed = status !== t.status;
	t.status = status;
	if (status !== "done") return changed;
	t.done = true;
	t.notified = true;
	notifyFinished(ctx, t);
	recordOutcome(t, "done", { statusFinal: status });
	return true;
}

async function pollSubagents(ctx: ExtensionContext): Promise<void> {
	if (!isInHerdr()) return;
	if (!currentState) return;
	const state = currentState;
	let statuses: Map<string, string>;
	try {
		statuses = await fetchAgentStatusMap();
	} catch {
		return; // transient: herdr unavailable
	}
	if (currentState !== state || ctx.sessionManager.getSessionId() !== state.sessionId) return;
	let changed = false;
	for (const name of Object.keys(state.subagents)) {
		if (applySubagentStatus(ctx, state.subagents[name], statuses.get(name))) changed = true;
	}
	if (changed) persistState();
	if (!hasPendingSubagents()) stopNotifyTimer();
}

// --- Durable subagent outcome: record, retain, emit -------------------

/** Best-effort provenance from the AGENT_CTX / herdr environment. */
function provenance(): { agentAddress?: string; machine?: string } {
	const agentAddress = process.env.AGENT_CTX_AGENT_ADDRESS ?? process.env.HERDR_AGENT_ADDRESS;
	const machine = process.env.AGENT_CTX_MACHINE_ID ?? process.env.HOSTNAME;
	return { agentAddress, machine };
}

function ensureSessionHistory(): SubagentHistoryEntry[] {
	if (!currentState) currentState = { sessionId: "ephemeral", subagents: {} };
	if (!currentState.history) currentState.history = [];
	return currentState.history;
}

/** Append one closure/completion entry to the node-local durable ledger. */
function appendDurableHistory(entry: SubagentHistoryEntry): void {
	try {
		fs.mkdirSync(path.dirname(HISTORY_PATH), { recursive: true });
		fs.appendFileSync(HISTORY_PATH, `${JSON.stringify(entry)}\n`, "utf8");
	} catch {
		// non-fatal: per-session history still holds the record
	}
}

/** Best-effort POST to the gvnr fleet-intake audit log (never blocks the session). */
async function emitGvnrEvent(entry: SubagentHistoryEntry): Promise<void> {
	if (!GVNR_EVENT_URL) return; // not wired up: durable ledger + session history still apply
	const causation = provenance();
	const body = {
		proto: "gvnr-dpty",
		version: "0.1.0",
		kind: "event",
		causation: {
			origin: causation.agentAddress ?? "pi-session-tools",
			machine: causation.machine ?? "",
			purpose: "subagent-closure",
		},
		payload: {
			ts: new Date(entry.endedAt).toISOString(),
			type: "subagent.closed",
			runner_id: entry.name,
			payload: {
				outcome: entry.outcome,
				label: entry.label,
				model: entry.model,
				cwd: entry.cwd,
				statusFinal: entry.statusFinal,
			},
		},
	};
	try {
		await fetch(`${GVNR_EVENT_URL.replace(/\/$/, "")}/events`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(GVNR_TOKEN ? { authorization: `Bearer ${GVNR_TOKEN}` } : {}),
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(5000),
		});
	} catch {
		// best-effort: never fail the session over an event emit
	}
}

/** Record a terminal outcome for a subagent exactly once: durable ledger + session history + gvnr. */
function recordOutcome(
	t: TrackedSubagent,
	outcome: SubagentOutcome,
	extra: { statusFinal?: string; workspaceId?: string } = {}
): void {
	if (t.endedAt) return; // already recorded
	t.outcome = outcome;
	t.endedAt = Date.now();
	const entry: SubagentHistoryEntry = {
		name: t.name,
		label: t.label,
		paneId: t.paneId,
		tabId: t.tabId,
		model: t.model,
		cwd: t.cwd,
		spawnedAt: t.spawnedAt,
		endedAt: t.endedAt,
		outcome,
		statusFinal: extra.statusFinal ?? t.status,
		workspaceId: extra.workspaceId,
		agentAddress: provenance().agentAddress,
		// Carried through verbatim: the original launch receipt is never reauthored.
		...(t.delegation ? { delegation: t.delegation } : {}),
	};
	appendDurableHistory(entry);
	const hist = ensureSessionHistory();
	hist.push(entry);
	persistState();
	void emitGvnrEvent(entry);
}

// --- herdr socket event subscription (push close/exit detection) ------

const EVENT_SUB_TYPES = ["tab.closed", "pane.closed", "pane.exited"];
let eventSocket: net.Socket | null = null;
let eventReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let eventSubscriberStopped = false;
let eventBuf = "";

function stopEventSubscriber(): void {
	// A deliberate stop must also suppress the reconnect loop. Otherwise the
	// destroyed socket's close/error handler re-arms the reconnect timer and
	// the extension keeps the process's event loop alive forever after
	// session_shutdown (e.g. `pi -p` single-shot never exits, see piext-ge92).
	eventSubscriberStopped = true;
	if (eventReconnectTimer) {
		clearTimeout(eventReconnectTimer);
		eventReconnectTimer = null;
	}
	if (eventSocket) {
		try {
			eventSocket.destroy();
		} catch {
			// ignore
		}
		eventSocket = null;
	}
}

/** Correlate a herdr lifecycle event to a tracked subagent and record a closure. */
function handleEventEnvelope(env: { event?: unknown; data?: unknown }): void {
	if (!currentState) return;
	const kind = env.event;
	const data = (env.data ?? {}) as Record<string, unknown>;
	const paneId = typeof data.pane_id === "string" ? data.pane_id : undefined;
	const tabId = typeof data.tab_id === "string" ? data.tab_id : undefined;
	const workspaceId = typeof data.workspace_id === "string" ? data.workspace_id : undefined;
	const matched = Object.values(currentState.subagents).filter((t) => {
		if (t.done || t.gone) return false;
		if (kind === "tab_closed" && tabId && t.tabId === tabId) return true;
		if ((kind === "pane_closed" || kind === "pane_exited") && paneId && t.paneId === paneId) return true;
		return false;
	});
	for (const t of matched) {
		t.gone = true;
		recordOutcome(t, "closed", { workspaceId });
	}
	if (matched.length > 0) persistState();
}

function handleEventLine(line: string): void {
	const trimmed = line.trim();
	if (!trimmed) return;
	let msg: unknown;
	try {
		msg = JSON.parse(trimmed);
	} catch {
		return;
	}
	if (!msg || typeof msg !== "object") return;
	const m = msg as Record<string, unknown>;
	// subscription confirmed
	if (m.id && (m as { result?: unknown }).result && typeof (m as { result?: unknown }).result === "object") {
		const r = (m as { result?: { type?: string } }).result;
		void r; // subscription_started confirmation; nothing further to mark
		return;
	}
	// pushed lifecycle event envelope
	if (typeof m.event === "string" && m.data) handleEventEnvelope(m);
}

/** Open a best-effort NDJSON event subscription to herdr over HERDR_SOCKET_PATH. */
function startEventSubscriber(pi: ExtensionAPI): void {
	if (!isInHerdr()) return;
	if (eventSubscriberStopped) return; // deliberately stopped (shutdown)
	if (eventSocket) return; // already connected/reconnecting
	const sockPath = process.env.HERDR_SOCKET_PATH;
	if (!sockPath) return;
	try {
		eventSocket = net.createConnection(sockPath);
	} catch {
		eventSocket = null;
		return;
	}
	const sock = eventSocket;
	eventBuf = "";
	sock.on("connect", () => {
		sock.write(
			`${JSON.stringify({
				id: `sub-${Date.now()}`,
				method: "events.subscribe",
				params: { subscriptions: EVENT_SUB_TYPES.map((type) => ({ type })) },
			})}\n`
		);
	});
	sock.on("data", (chunk) => {
		eventBuf += chunk.toString();
		while (true) {
			const idx = eventBuf.indexOf("\n");
			if (idx < 0) break;
			const line = eventBuf.slice(0, idx);
			eventBuf = eventBuf.slice(idx + 1);
			handleEventLine(line);
		}
	});
	const teardown = () => {
		if (eventSocket === sock) eventSocket = null;
		// After a deliberate stop (session_shutdown) never reschedule the
		// reconnect, or the timer keeps the process's event loop alive in
		// single-shot (print/json) mode and `pi -p` never exits.
		if (!shouldReconnect(eventSubscriberStopped)) return;
		if (!eventReconnectTimer) {
			eventReconnectTimer = setTimeout(() => {
				eventReconnectTimer = null;
				startEventSubscriber(pi);
			}, 5000);
		}
	};
	sock.on("close", teardown);
	sock.on("error", () => teardown());
}

function randomName(): string {
	return `${NAME_PREFIX}${Math.random().toString(36).slice(2, 8)}`;
}

function randomSideName(): string {
	return `side-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Fork the current session into a brand-new session FILE, then open pi in a
 * new named herdr tab from that fork.
 *
 * We do NOT point two TUIs at the same session file (pi is single-writer;
 * two writers would diverge/collide without auto-branching). Instead we fork
 * to a fresh file via `pi --fork`, whose header records the parent session.
 */
async function openSideTab(opts: {
	ctx: ExtensionContext;
	label: string;
	cwd?: string;
	model?: string;
	instruction?: string;
}) {
	const sessionFile = opts.ctx.sessionManager.getSessionFile();
	if (!sessionFile) {
		throw new Error("No current session file to fork (ephemeral --no-session?).");
	}

	const name = randomSideName();
	const cwd = opts.cwd ?? opts.ctx.sessionManager.getCwd() ?? opts.ctx.cwd;
	const route = await resolveRoute(process.env);
	if (!route.ready) throw new Error(route.reason);
	if (route.owner === "tmux") {
		return openTmuxSide({
			pane: process.env.TMUX_PANE!,
			label: opts.label,
			cwd,
			sessionFile,
			parentSessionId: opts.ctx.sessionManager.getSessionId(),
			model: opts.model,
			instruction: opts.instruction,
		});
	}
	if (route.owner !== "herdr") throw new Error("Side windows require an active Herdr or tmux session.");

	if (!route.workspaceId) throw new Error("Cannot determine spawning workspace; refusing focused-workspace fallback.");
	const launch = sideLaunch({
		label: opts.label,
		cwd,
		sessionFile,
		parentSessionId: opts.ctx.sessionManager.getSessionId(),
		model: opts.model,
	});
	const tabRes = await herdr([
		"tab",
		"create",
		"--workspace",
		route.workspaceId,
		"--label",
		launch.name,
		"--cwd",
		cwd,
		"--no-focus",
	]);
	const paneId = tabRes?.result?.root_pane?.pane_id;
	const tabId = tabRes?.result?.tab?.tab_id;
	if (!paneId) {
		throw new Error(`herdr tab create failed: ${JSON.stringify(tabRes).slice(0, 400)}`);
	}

	const piArgs = launch.argv;
	const startRes = await startAgentWithRetry(["agent", "start", name, "--kind", "pi", "--pane", paneId, "--", ...piArgs]);
	if (startRes?.error || !startRes?.result?.agent?.name) {
		throw new Error(`herdr agent start failed: ${JSON.stringify(startRes).slice(0, 400)}`);
	}

	if (opts.instruction) {
		await herdr(["agent", "prompt", name, opts.instruction]);
	}

	return { name: launch.name, tabId, paneId };
}

const SUBAGENT_ACTIONS = ["spawn", "list", "info"] as const;
type SubagentAction = (typeof SUBAGENT_ACTIONS)[number];

interface SubagentToolParams {
	action?: SubagentAction;
	task?: string;
	model?: string;
	kind?: string;
	loadout?: string;
	tabLabel?: string;
	cwd?: string;
}

const SubagentToolParamsSchema = Type.Object({
	action: Type.Optional(
		Type.Union(
			SUBAGENT_ACTIONS.map((a) => Type.Literal(a)),
			{
				description:
					"What to do: 'spawn' (default) delegate a task, 'list' this session's subagents, 'info' available compute/cost/privacy.",
			}
		)
	),
	task: Type.Optional(Type.String({ description: "Task to delegate to a new subagent (action=spawn)." })),
	model: Type.Optional(Type.String({ description: "Model id to spawn (action=spawn). Defaults to the loadout/current model." })),
	kind: Type.Optional(Type.String({ description: "herdr agent kind (action=spawn). Default 'pi'; e.g. 'claude', 'codex'." })),
	loadout: Type.Optional(
		Type.String({ description: "Named loadout to gate/choose the model (action=spawn), e.g. 'local', 'data-privacy'." })
	),
	tabLabel: Type.Optional(Type.String({ description: "Label for the new herdr tab (action=spawn)." })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the subagent (action=spawn)." })),
});

// --- Confirmation with per-session allow mode -------------------------

/**
 * Confirmation modal for subagent spawns (non-auto allow modes): shows the
 * spawn detail, a live countdown (whenever a deadline is armed), and three
 * actions — allow, deny, or change the subagent model via a fuzzy picker
 * (when `modelEditable`; only the pi kind actually consumes the model).
 * Pressing m opens the picker; Esc there returns to the confirmation with a
 * fresh countdown. Auto-decide is suspended while the picker is open.
 * A confirmation never waits indefinitely: `timeoutMs` bounds the dialog
 * (config `confirmTimeoutMs` 0 disables the bound) and expiry auto-denies
 * unless `onTimeoutAllow` — an approval always requires a live human answer.
 * The tool call's abort signal denies immediately.
 */
function spawnConfirm(
	ctx: ExtensionContext,
	detail: string,
	timeoutMs: number | null,
	onTimeoutAllow: boolean,
	modelEditable: boolean,
	signal?: AbortSignal
): Promise<SpawnDecision> {
	return ctx.ui.custom<SpawnDecision>((tui, theme, _kb, done) => {
		// Waiting on the human to approve spawn — show as blocked in herdr.
		herdrReport("blocked", "subagent spawn confirmation");
		let settled = false;
		let deadline = timeoutMs !== null && timeoutMs > 0 ? Date.now() + timeoutMs : null;
		let cachedLines: string[] | undefined;
		let timer: ReturnType<typeof setInterval> | null = null;
		let picking = false;

		const search = new Input();
		try {
			search.focused = true;
		} catch {
			// focus is best-effort; input still works without it
		}
		interface ModelRow {
			full: string;
			label: string;
			match: string;
		}
		let modelRows: ModelRow[] | null = null;
		let visible: ModelRow[] = [];
		let selected = 0;
		const maxPickVisible = 10;

		function finish(v: SpawnDecision): void {
			if (settled) return;
			settled = true;
			if (timer) clearInterval(timer);
			signal?.removeEventListener("abort", onAbort);
			herdrReport("working");
			herdrRelease();
			done(v);
		}

		function onAbort(): void {
			finish({ ok: false });
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) {
			// Defer so the factory returns its handlers before done() fires.
			queueMicrotask(onAbort);
		}

		function refresh(): void {
			cachedLines = undefined;
			tui.requestRender();
		}

		function armTimer(): void {
			if (deadline === null) return;
			if (timer) clearInterval(timer);
			timer = setInterval(() => {
				if (settled || picking) return;
				if (deadline !== null && Date.now() >= deadline) {
					finish({ ok: onTimeoutAllow });
				} else {
					refresh();
				}
			}, 500);
		}

		function ensureModelRows(): void {
			if (modelRows) return;
			modelRows = collectModels(ctx).map((m) => {
				const full = `${m.provider}/${m.id}`;
				return { full, label: `${m.name}  (${full})`, match: `${m.name} ${full}` };
			});
			visible = modelRows;
		}

		function recomputePick(): void {
			if (!modelRows) return;
			const q = search.getValue().trim();
			visible = q ? fuzzyFilter(modelRows, q, (r) => r.match) : modelRows;
			if (selected >= visible.length) selected = Math.max(0, visible.length - 1);
			if (selected < 0) selected = 0;
		}

		function openPicker(): void {
			picking = true;
			ensureModelRows();
			search.setValue("");
			selected = 0;
			recomputePick();
			refresh();
		}

		function closePicker(): void {
			picking = false;
			// fresh countdown: browsing the picker counts as input
			deadline = timeoutMs !== null && timeoutMs > 0 ? Date.now() + timeoutMs : null;
			armTimer();
			refresh();
		}

		armTimer();

		function handleConfirmInput(data: string): boolean {
			if (matchesKey(data, Key.escape) || data === "n" || data === "N") {
				finish({ ok: false });
				return true;
			}
			if (matchesKey(data, Key.enter) || data === "y" || data === "Y") {
				finish({ ok: true });
				return true;
			}
			if (modelEditable && (data === "m" || data === "M")) {
				openPicker();
				return true;
			}
			return false;
		}

		function handlePickInput(data: string): void {
			if (matchesKey(data, Key.escape)) {
				closePicker();
				return;
			}
			if (matchesKey(data, Key.up)) {
				if (visible.length > 0) selected = (selected - 1 + visible.length) % visible.length;
				refresh();
				return;
			}
			if (matchesKey(data, Key.down)) {
				if (visible.length > 0) selected = (selected + 1) % visible.length;
				refresh();
				return;
			}
			if (matchesKey(data, Key.pageUp)) {
				selected = Math.max(0, selected - maxPickVisible);
				refresh();
				return;
			}
			if (matchesKey(data, Key.pageDown)) {
				selected = Math.min(visible.length - 1, selected + maxPickVisible);
				refresh();
				return;
			}
			if (matchesKey(data, Key.enter)) {
				const row = visible[selected];
				if (row) finish({ ok: true, model: row.full });
				return;
			}
			search.handleInput(data);
			recomputePick();
			refresh();
		}

		function handleInput(data: string): void {
			if (picking) {
				handlePickInput(data);
			} else if (!handleConfirmInput(data)) {
				refresh();
			}
		}

		function renderPicker(width: number): string[] {
			const rw = Math.max(1, width);
			const lines: string[] = [];
			lines.push(theme.fg("accent", "─".repeat(rw)));
			lines.push(...wrapTextWithAnsi(theme.fg("accent", "Change subagent model:"), rw));
			lines.push("");
			lines.push(...search.render(Math.max(1, rw - 2)).map((l) => ` ${l}`));
			lines.push("");
			if (visible.length === 0) {
				lines.push(theme.fg("warning", "  No matching models"));
			} else {
				const start = Math.max(0, Math.min(selected - Math.floor(maxPickVisible / 2), visible.length - maxPickVisible));
				const end = Math.min(start + maxPickVisible, visible.length);
				for (let i = start; i < end; i++) {
					const row = visible[i];
					const isSelected = i === selected;
					const prefix = isSelected ? theme.fg("accent", "→ ") : "  ";
					const labelWidth = Math.max(1, rw - visibleWidth(prefix) - 2);
					const label = truncateToWidth(row.label, labelWidth, "…");
					lines.push(isSelected ? theme.fg("accent", `${prefix}${label}`) : prefix + label);
				}
				if (start > 0 || end < visible.length) lines.push(theme.fg("dim", `  (${selected + 1}/${visible.length})`));
			}
			lines.push("");
			lines.push(...wrapTextWithAnsi(theme.fg("dim", "Type to fuzzy-filter • ↑↓ navigate • Enter select • Esc back"), rw));
			lines.push(theme.fg("accent", "─".repeat(rw)));
			return lines;
		}

		function render(width: number): string[] {
			if (picking) return renderPicker(width);
			if (cachedLines) return cachedLines;
			const rw = Math.max(1, width);
			const lines: string[] = [];
			lines.push(theme.fg("accent", "─".repeat(rw)));
			const countdown =
				deadline !== null
					? `  (auto-${onTimeoutAllow ? "allow" : "deny"} in ${Math.max(0, Math.ceil((deadline - Date.now()) / 1000))}s)`
					: "";
			lines.push(...wrapTextWithAnsi(theme.fg("accent", `Spawn subagent?${countdown}`), rw));
			lines.push("");
			lines.push(...wrapTextWithAnsi(theme.fg("muted", detail), rw));
			lines.push("");
			const hints = ["[y] allow", "[n] deny"];
			if (modelEditable) hints.push("[m] change model");
			hints.push("Esc deny", "Enter allow");
			lines.push(...wrapTextWithAnsi(theme.fg("dim", hints.join(" • ")), rw));
			lines.push(theme.fg("accent", "─".repeat(rw)));
			cachedLines = lines;
			return lines;
		}

		return { render, handleInput, invalidate: refresh };
	});
}

/** Decide whether a spawn is allowed, honouring the session's allow mode. */
export async function approveSpawn(
	ctx: ExtensionContext,
	config: SubagentConfig,
	detail: string,
	modelEditable: boolean,
	events?: PrivateUiEvents
): Promise<SpawnDecision> {
	const mode = sessionAllowMode(config);
	if (mode === "auto") return { ok: true };
	// RPC has dialogs but no custom terminal components. Never convert a
	// missing approval surface into permission; only explicit auto mode skips it.
	if (!ctx.hasUI) return { ok: false };
	// Every non-auto confirmation is a bounded wait (config `confirmTimeoutMs`;
	// 0 is the explicit unbounded opt-out). Expiry denies in confirm mode and
	// follows autoDecision in timeout mode — never the other way round.
	const confirmWait = sessionConfirmTimeout(config);
	const boundedWait = confirmWait > 0 ? confirmWait : null;
	if (ctx.mode === "rpc") {
		const confirmed = await ctx.ui.confirm("Spawn subagent?", detail, {
			signal: ctx.signal,
			...(boundedWait !== null ? { timeout: boundedWait } : {}),
		});
		// RPC dialogs resolve false on expiry, so a timed-out confirm mode —
		// even with autoDecision allow — fails closed there.
		return { ok: confirmed === true };
	}
	if (ctx.mode !== "tui") return { ok: false };
	const onTimeoutAllow = mode !== "confirm" && sessionAutoDecision(config) === "allow";
	// A protected choice (owner 2026-12-06): the client holding input can answer it and the
	// bridge lists it as waiting; the terminal modal stays the local presenter.
	return relaySpawnApproval({
		events,
		signal: ctx.signal ?? new AbortController().signal,
		detail,
		waitMs: boundedWait,
		onTimeoutAllow,
		local: (signal, remaining) =>
			spawnConfirm(
				ctx,
				detail,
				remaining,
				onTimeoutAllow,
				modelEditable,
				AbortSignal.any([signal, ...(ctx.signal ? [ctx.signal] : [])])
			),
	});
}

// --- Model / provider picker with loadouts ----------------------------

interface ModelInfo {
	provider: string;
	id: string;
	name: string;
}

function collectModels(ctx: ExtensionContext): ModelInfo[] {
	const models = ctx.modelRegistry.getAvailable?.() ?? [];
	const out: ModelInfo[] = [];
	for (const m of models) {
		const provider = String(m?.provider ?? "");
		const id = String(m?.id ?? "");
		if (!provider || !id) continue;
		out.push({ provider, id, name: String(m?.name ?? id) });
	}
	out.sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : a.name < b.name ? -1 : 1));
	return out;
}

function settingsSnapshot(ctx: ExtensionContext) {
	const config = loadConfig();
	const effective = effectiveAllowlist(config);
	const registry = collectModels(ctx).map((m) => `${m.provider}/${m.id}`);
	const models = registry.filter((id) => allowedBy(effective.patterns, id));
	let settingsTruncated = false;
	const limited = (items: string[]) => {
		const kept = fitEntries(items.filter((id) => id.length <= 1000).slice(0, 64), [], 2500);
		if (kept.length !== items.length) settingsTruncated = true;
		return kept;
	};
	const force = currentState?.forceLoadout;
	const loadout = force && force.length <= 1000 ? force : null;
	if (force && loadout === null) settingsTruncated = true;
	const availableModels = limited(models);
	return {
		spawnEnabled: config.enabled,
		allowMode: sessionAllowMode(config),
		autoDecision: sessionAutoDecision(config),
		confirmTimeoutMs: sessionConfirmTimeout(config),
		maxSubagents: sessionMaxSubagents(config),
		loadout,
		allowlistSource: effective.source.slice(0, 1000),
		allowlistPatterns: limited(effective.patterns),
		allowedKinds: limited(sessionAllowedKinds(config)),
		allowGlobalLoadouts: sessionAllowGlobalLoadouts(),
		localLoadouts: limited(Object.keys(currentState?.loadouts ?? {})),
		globalLoadouts: limited(Object.keys(config.loadouts)),
		availableSubagentModels: availableModels,
		availableSubagentModelCount: models.length,
		registryAvailableModelCount: registry.length,
		modelsTruncated: models.length !== availableModels.length,
		settingsTruncated,
	};
}

// --- Model allowlist palette (fuzzy, scoped-by-default) ---------------

interface PaletteModel {
	provider: string;
	id: string;
	name: string;
	tags: string[];
}

interface PaletteLoadout {
	name: string;
	ids: string[];
	tags: string[];
}

interface PaletteRow {
	kind: "model" | "provider" | "loadout";
	/** Pattern toggled in the working set (model/provider rows). */
	pattern?: string;
	/** Loadout name (loadout rows). */
	loadout?: PaletteLoadout;
	label: string;
	match: string;
}

/**
 * Fuzzy allowlist palette: empty query shows only what's scoped (allowed
 * patterns + catalog loadouts); typing fuzzy-searches the full catalog
 * (name, provider/id, tags) with a hard row cap, so the registry's full
 * model list never floods the screen.
 *
 * Keys: space/Enter toggle a model (Enter advances for fast multi-add),
 * provider/* rows appear for typed provider prefixes, Enter on a loadout
 * applies it as the whole allowlist, Esc saves & closes, ctrl+r reverts.
 */
function runAllowlistPalette(
	ctx: ExtensionContext,
	models: PaletteModel[],
	loadouts: PaletteLoadout[],
	initial: string[]
): Promise<string[]> {
	return ctx.ui.custom<string[]>((tui, theme, _kb, done) => {
		const search = new Input();
		try {
			search.focused = true;
		} catch {
			// focus is best-effort; input still works without it
		}

		const working = new Set(initial);
		let selected = 0;
		const maxMatches = 10;
		const maxAllowedShown = 8;
		let cachedLines: string[] | undefined;
		type Item = { kind: "header"; label: string } | { kind: "row"; row: PaletteRow };
		let items: Item[] = [];

		const refresh = (): void => {
			cachedLines = undefined;
			tui.requestRender();
		};

		function modelRow(m: PaletteModel): PaletteRow {
			const pattern = `${m.provider}/${m.id}`;
			return {
				kind: "model",
				pattern,
				label: `${working.has(pattern) || allowedBy([...working], pattern) ? "☑" : "☐"} ${m.name}  (${pattern})${m.tags.length ? `  ${m.tags.join(", ")}` : ""}`,
				match: `${m.name} ${pattern} ${m.tags.join(" ")}`,
			};
		}

		function providerRow(provider: string): PaletteRow {
			const pattern = `${provider}/*`;
			return {
				kind: "provider",
				pattern,
				label: `${working.has(pattern) ? "☑" : "☐"} ${provider} — whole provider`,
				match: `${provider} provider/*`,
			};
		}

		function loadoutRow(l: PaletteLoadout): PaletteRow {
			return {
				kind: "loadout",
				loadout: l,
				label: `${l.name}  · ${l.ids.length} model(s)${l.tags.length ? `  ${l.tags.join(", ")}` : ""}`,
				match: `loadout ${l.name} ${l.tags.join(" ")}`,
			};
		}

		function buildItems(): Item[] {
			const q = search.getValue().trim();
			const out: Item[] = [];
			if (!q) {
				// Scoped-by-default: only allowed patterns + loadouts.
				const allowed = [...working].sort();
				if (allowed.length > 0) {
					out.push({ kind: "header", label: `Allowed (${allowed.length})` });
					for (const pattern of allowed.slice(0, maxAllowedShown)) {
						const m = models.find((x) => `${x.provider}/${x.id}` === pattern);
						out.push({
							kind: "row",
							row: m ? modelRow(m) : { kind: "model", pattern, label: `☑ ${pattern}`, match: pattern },
						});
					}
					if (allowed.length > maxAllowedShown)
						out.push({ kind: "header", label: `+ ${allowed.length - maxAllowedShown} more allowed` });
				} else {
					out.push({ kind: "header", label: "Allowed: none (all models allowed)" });
				}
				if (loadouts.length > 0) {
					out.push({ kind: "header", label: "Loadouts (space applies; replaces the allowlist)" });
					for (const l of loadouts) out.push({ kind: "row", row: loadoutRow(l) });
				}
				return out;
			}

			// Fuzzy over the full catalog, capped.
			const modelMatches = fuzzyFilter(models.map(modelRow), q, (r) => r.match).slice(0, maxMatches);
			const providers = [...new Set(modelMatches.map((r) => (r.pattern ?? "").split("/")[0] ?? ""))];
			if (q.includes("/")) {
				for (const p of providers.slice(0, 3)) out.push({ kind: "row", row: providerRow(p) });
			}
			for (const r of modelMatches) out.push({ kind: "row", row: r });
			const loadoutMatches = fuzzyFilter(loadouts, q, (l) => `loadout ${l.name} ${l.tags.join(" ")}`)
				.slice(0, 4)
				.map(loadoutRow);
			if (loadoutMatches.length > 0) {
				out.push({ kind: "header", label: "Loadouts" });
				for (const r of loadoutMatches) out.push({ kind: "row", row: r });
			}
			if (out.length === 0) out.push({ kind: "header", label: "No matches" });
			return out;
		}

		function recompute(): void {
			items = buildItems();
			const sel = items[selected];
			if (!sel || sel.kind === "header") {
				selected = clampRowSelection(items, selected);
			}
		}

		function clampRowSelection(items2: Item[], from: number): number {
			let idx = Math.max(0, Math.min(from, items2.length - 1));
			while (idx < items2.length - 1 && items2[idx].kind === "header") idx++;
			if (items2[idx]?.kind === "header") {
				idx = items2.length - 1;
				while (idx > 0 && items2[idx].kind === "header") idx--;
			}
			return idx;
		}

		function applyRow(row: PaletteRow): void {
			if (row.kind === "loadout" && row.loadout) {
				working.clear();
				for (const id of row.loadout.ids) working.add(id);
			} else if (row.pattern) {
				if (working.has(row.pattern)) working.delete(row.pattern);
				else working.add(row.pattern);
			}
		}

		function move(delta: number): void {
			if (items.length === 0) return;
			let idx = selected;
			for (let step = 0; step < Math.abs(delta); step++) {
				do {
					idx += Math.sign(delta);
				} while (idx >= 0 && idx < items.length && items[idx]?.kind === "header");
				if (idx < 0 || idx >= items.length) {
					idx = Math.max(0, Math.min(idx, items.length - 1));
					while (idx > 0 && items[idx]?.kind === "header") idx--;
					break;
				}
			}
			selected = Math.max(0, Math.min(idx, items.length - 1));
		}

		function handleInput(data: string): void {
			if (matchesKey(data, Key.escape)) {
				done([...working].sort());
				return;
			}
			if (matchesKey(data, "ctrl+r")) {
				working.clear();
				for (const p of initial) working.add(p);
				recompute();
				refresh();
				return;
			}
			if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
				const delta = matchesKey(data, Key.up) ? -1 : 1;
				if (items.length > 0) move(delta);
				refresh();
				return;
			}
			if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown)) {
				const delta = matchesKey(data, Key.pageUp) ? -maxMatches : maxMatches;
				if (items.length > 0) move(delta);
				refresh();
				return;
			}
			if (matchesKey(data, Key.space) || matchesKey(data, Key.enter)) {
				const item = items[selected];
				if (item?.kind === "row") {
					applyRow(item.row);
					recompute();
					// Enter advances for fast multi-add; space stays put.
					if (matchesKey(data, Key.enter) && item.row.kind === "model") move(1);
				}
				refresh();
				return;
			}
			if (matchesKey(data, Key.backspace)) {
				// let Input handle its own backspace
			}
			search.handleInput(data);
			recompute();
			refresh();
		}

		function render(width: number): string[] {
			if (cachedLines) return cachedLines;
			const rw = Math.max(1, width);
			const lines: string[] = [];
			lines.push(theme.fg("accent", "─".repeat(rw)));
			lines.push(
				...wrapTextWithAnsi(
					theme.fg("accent", `Allowed subagent models — ${working.size} pattern(s) in this session's allowlist`),
					rw
				)
			);
			lines.push("");
			lines.push(...search.render(Math.max(1, rw - 2)).map((l) => ` ${l}`));
			lines.push("");

			const selRow = items[selected];
			for (let i = 0; i < items.length; i++) {
				const item = items[i];
				if (item.kind === "header") {
					lines.push(theme.fg("muted", theme.fg("accent", `▾ ${item.label}`)));
				} else {
					const isSel = i === selected;
					const prefix = isSel ? theme.fg("accent", "→ ") : "  ";
					const line = `${prefix}${item.row.label}`;
					lines.push(truncateToWidth(isSel ? theme.fg("accent", line) : line, rw));
				}
			}
			void selRow;

			lines.push("");
			lines.push(
				...wrapTextWithAnsi(
					theme.fg(
						"dim",
						"Type to fuzzy-search all models • space/Enter toggle (Enter advances) • Esc save & close • ctrl+r revert"
					),
					rw
				)
			);
			lines.push(theme.fg("accent", "─".repeat(rw)));
			cachedLines = lines;
			return lines;
		}

		recompute();

		return {
			render,
			invalidate: (): void => {
				cachedLines = undefined;
			},
			handleInput,
		};
	});
}

async function openModelPicker(ctx: ExtensionContext, config: SubagentConfig): Promise<boolean> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(
			"The model palette requires Pi TUI; use /subagent models add <glob> or /subagent models loadout load <name> here",
			"warning"
		);
		return false;
	}
	const registry = collectModels(ctx);
	if (registry.length === 0) {
		ctx.ui.notify("No models found in the registry (ctx.modelRegistry.getAvailable()).", "warning");
		return false;
	}

	// Catalog tags scope the search ("local", "data-privacy", ...) and loadouts
	// become one-keypress allowlist presets. Loadout sources: catalog tag scopes,
	// then config/session pattern presets (first definition of a name wins).
	const catalog = loadCatalog(ctx.cwd);
	const catalogTags = new Map<string, string[]>();
	for (const m of catalog.models ?? []) {
		if (m.provider && m.id) catalogTags.set(`${m.provider}/${m.id}`, m.tags ?? []);
	}
	const models: PaletteModel[] = registry.map((m) => ({
		provider: m.provider,
		id: m.id,
		name: m.name,
		tags: catalogTags.get(`${m.provider}/${m.id}`) ?? [],
	}));

	const loadouts: PaletteLoadout[] = [];
	const seenLoadouts = new Set<string>();
	for (const [name, def] of Object.entries(catalog.loadouts ?? {})) {
		seenLoadouts.add(name);
		loadouts.push({ name, ids: resolveLoadoutModelIds(catalog, name), tags: def.tags ?? [] });
	}
	for (const [name, def] of Object.entries(config.loadouts)) {
		if (seenLoadouts.has(name)) continue;
		seenLoadouts.add(name);
		loadouts.push({ name, ids: normalizeLoadout(def).models, tags: [] });
	}
	for (const [name, def] of Object.entries(currentState?.loadouts ?? {})) {
		if (seenLoadouts.has(name)) continue;
		seenLoadouts.add(name);
		loadouts.push({ name, ids: normalizeLoadout(def).models, tags: [] });
	}

	const eff = effectiveAllowlist(config);
	const result = await runAllowlistPalette(ctx, models, loadouts, eff.patterns);

	// Save into this session's own allowlist, clearing any force pin so the
	// explicit selection takes effect.
	ensureSessionState(ctx);
	if (currentState) currentState.allowlist = result;
	if (currentState) currentState.forceLoadout = undefined;
	persistState();
	const n = result.length;
	ctx.ui.notify(
		`Session allowlist updated${eff.source === "global" ? " (was using global default)" : ""}: ${n === 0 ? "all models allowed (set is empty)" : `${n} pattern(s): ${result.join(", ")}`}`,
		"info"
	);
	return true;
}

// --- Relay (send last output to another tab) --------------------------

interface SessionMessageLike {
	type: string;
	message?: { role?: string; content?: unknown };
}

/** A saved SSH machine (herdr >= 0.9.1) whose agents can be reached via `--machine`. */
interface RelayMachine {
	id: string;
	label: string;
}

interface RelayTarget {
	/** Stable unique key across local + remote targets (pane ids are scoped per server). */
	key: string;
	paneId: string;
	label: string;
	/** Picker section: workspace/repo label (local) or machine + workspace (remote). */
	group: string;
	/** Set for agents living on a saved SSH machine; undefined = local server. */
	machine?: RelayMachine;
}

interface AgentListEnvelope {
	result?: {
		agents?: Array<{
			pane_id?: unknown;
			tab_id?: unknown;
			workspace_id?: unknown;
			terminal_title_stripped?: unknown;
			cwd?: unknown;
		}>;
	};
}

interface TabListEnvelope {
	result?: { tabs?: Array<{ tab_id?: unknown; label?: unknown }> };
}

interface WorkspaceListEnvelope {
	result?: { workspaces?: Array<{ workspace_id?: unknown; label?: unknown }> };
}

/** id → label map for tabs/workspaces, fetched fresh on every /send. */
type LabelMap = Map<string, string>;

/** One profile from `herdr machine list --json`. */
interface SavedMachineProfile {
	id?: unknown;
	label?: unknown;
	enabled?: unknown;
}

function contentToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((c) => {
				if (
					c &&
					typeof c === "object" &&
					(c as { type?: string }).type === "text" &&
					typeof (c as { text?: unknown }).text === "string"
				) {
					return (c as { text: string }).text;
				}
				return "";
			})
			.filter(Boolean)
			.join("\n")
			.trim();
	}
	return "";
}

function getLastAgentOutput(ctx: ExtensionContext): string {
	const entries = ctx.sessionManager.getEntries?.() ?? [];
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as SessionMessageLike | undefined;
		if (!entry || entry.type !== "message") continue;
		if (entry.message?.role !== "assistant") continue;
		const text = contentToText(entry.message.content);
		if (text) return text;
	}
	return "";
}

/** Saved SSH machine profiles from `herdr machine list --json` (empty on failure/older herdr). */
async function listSavedMachines(): Promise<SavedMachineProfile[]> {
	let res: unknown;
	try {
		res = await herdr(["machine", "list", "--json"]);
	} catch {
		return [];
	}
	const wrapper = res as { endpoints?: unknown; machines?: unknown } | undefined;
	const list: unknown = Array.isArray(res)
		? res
		: Array.isArray(wrapper?.endpoints)
			? wrapper?.endpoints
			: Array.isArray(wrapper?.machines)
				? wrapper?.machines
				: [];
	return (list as unknown[]).filter((m): m is SavedMachineProfile => !!m && typeof m === "object");
}

/** herdr CLI prefix that routes commands at a relay target's machine (empty for local). */
function relayMachineArgs(target: RelayTarget): string[] {
	return target.machine ? ["--machine", target.machine.id] : [];
}

/** Tab id → tab label, fresh from `herdr tab list` (empty on failure; labels are best-effort). */
async function fetchTabLabels(args: string[]): Promise<LabelMap> {
	const out: LabelMap = new Map();
	try {
		const res = (await herdr([...args, "tab", "list"])) as TabListEnvelope | undefined;
		for (const t of res?.result?.tabs ?? []) {
			if (typeof t?.tab_id === "string" && typeof t?.label === "string" && t.label.trim()) {
				out.set(t.tab_id, t.label.trim());
			}
		}
	} catch {
		// fall back to terminal titles
	}
	return out;
}

/** Workspace id → workspace label (usually the repo/dir name), fresh from `herdr workspace list`. */
async function fetchWorkspaceLabels(args: string[]): Promise<LabelMap> {
	const out: LabelMap = new Map();
	try {
		const res = (await herdr([...args, "workspace", "list"])) as WorkspaceListEnvelope | undefined;
		for (const w of res?.result?.workspaces ?? []) {
			if (typeof w?.workspace_id === "string" && typeof w?.label === "string" && w.label.trim()) {
				out.set(w.workspace_id, w.label.trim());
			}
		}
	} catch {
		// fall back to the cwd basename
	}
	return out;
}

/** Append agents from one `agent list` envelope to the relay target list. */
function addRelayAgents(
	envelope: AgentListEnvelope | undefined,
	targets: RelayTarget[],
	seen: Set<string>,
	labelSeen: Set<string>,
	selfPane: string | undefined,
	tabLabels: LabelMap,
	wsLabels: LabelMap,
	machine?: RelayMachine
): void {
	for (const a of envelope?.result?.agents ?? []) {
		const paneId = a?.pane_id;
		if (typeof paneId !== "string" || !paneId) continue;
		if (!machine && selfPane && paneId === selfPane) continue;
		const key = machine ? `${machine.id}\u241f${paneId}` : paneId;
		if (seen.has(key)) continue;
		seen.add(key);
		const raw = a?.terminal_title_stripped || a?.cwd;
		const title = typeof raw === "string" && raw.trim() ? raw.trim() : paneId;
		// The herdr tab label is the name the user actually set; terminal titles go stale.
		const tabLabel = typeof a?.tab_id === "string" ? tabLabels.get(a.tab_id) : undefined;
		let label = tabLabel && tabLabel !== title ? `${tabLabel} — ${title}` : title;
		if (machine) label = `${machine.label}: ${label}`;
		if (labelSeen.has(label)) label = `${label} (${paneId})`;
		labelSeen.add(label);
		const cwd = typeof a?.cwd === "string" ? a.cwd : "";
		const cwdBase = cwd ? (cwd.split("/").pop() ?? cwd) : "";
		const ws = typeof a?.workspace_id === "string" ? (wsLabels.get(a.workspace_id) ?? cwdBase) : cwdBase;
		const group = machine ? `${machine.label}/${ws || "remote"}` : ws;
		targets.push({ key, paneId, label, group, machine });
	}
}

async function listRelayTargets(): Promise<{ targets: RelayTarget[]; warnings: string[] }> {
	const selfPane = process.env.HERDR_PANE_ID;
	const seen = new Set<string>();
	const labelSeen = new Set<string>();
	const targets: RelayTarget[] = [];
	const warnings: string[] = [];

	try {
		// Titles/labels are pulled fresh on every /send; terminal titles can go stale
		// (agents only update them on certain events), so tab labels take precedence.
		const [tabLabels, wsLabels] = await Promise.all([fetchTabLabels([]), fetchWorkspaceLabels([])]);
		addRelayAgents(
			(await herdr(["agent", "list"])) as AgentListEnvelope | undefined,
			targets,
			seen,
			labelSeen,
			selfPane,
			tabLabels,
			wsLabels
		);
	} catch (err) {
		warnings.push(`local agents: ${(err as Error)?.message ?? err}`);
	}

	// Remote agents: one `--machine agent list` per enabled saved SSH machine.
	for (const m of await listSavedMachines()) {
		const id = typeof m.id === "string" ? m.id : "";
		if (!id || m.enabled === false) continue;
		const label = typeof m.label === "string" && m.label.trim() ? m.label.trim() : id;
		try {
			const mArgs = ["--machine", id];
			const [mTabs, mWs] = await Promise.all([fetchTabLabels(mArgs), fetchWorkspaceLabels(mArgs)]);
			const envelope = (await herdr([...mArgs, "agent", "list"], { timeout: 30_000 })) as AgentListEnvelope | undefined;
			addRelayAgents(envelope, targets, seen, labelSeen, selfPane, mTabs, mWs, { id, label });
		} catch (err) {
			warnings.push(`${label}: ${(err as Error)?.message ?? err}`);
		}
	}

	return { targets, warnings };
}

function composeRelayMessage(note: string, output: string): string {
	const clean = note.trim();
	return clean ? `${clean}\n\n${output}` : output;
}

/**
 * Fuzzy target picker: a search box + fuzzy-filtered list.
 * Search matches characters in order (case-insensitive) against the target's
 * terminal title and pane id, scored and ranked.
 * Returns the chosen target key, or null on cancel.
 */
async function fuzzyTargetPicker(ctx: ExtensionContext, targets: RelayTarget[]): Promise<string | null> {
	interface Row {
		value: string;
		pane: string;
		label: string;
		match: string;
		group: string;
	}
	const sorted = [...targets].sort((a, b) => a.group.localeCompare(b.group) || a.label.localeCompare(b.label));
	const all: Row[] = sorted.map((t) => ({
		value: t.key,
		pane: t.paneId,
		label: t.label,
		match: `${t.label} ${t.paneId}`,
		group: t.group,
	}));
	type Item = { kind: "header"; label: string } | { kind: "row"; row: Row };

	function buildItems(rows: Row[]): Item[] {
		const items: Item[] = [];
		let last: string | null = null;
		for (const r of rows) {
			if (r.group !== last) {
				items.push({ kind: "header", label: r.group });
				last = r.group;
			}
			items.push({ kind: "row", row: r });
		}
		return items;
	}

	return ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
		const search = new Input();
		try {
			search.focused = true;
		} catch {
			// focus is best-effort; input still works without it
		}
		let visible: Row[] = all;
		let selected = 0;
		const maxListLines = Math.max(1, Math.min(all.length + Math.max(1, new Set(all.map((r) => r.group)).size), 22));
		let cachedLines: string[] | undefined;

		function recompute(query: string): void {
			const trimmed = query.trim();
			visible = trimmed ? fuzzyFilter(all, trimmed, (it) => it.match) : all;
			if (selected >= visible.length) selected = Math.max(0, visible.length - 1);
			if (selected < 0) selected = 0;
		}

		function refresh(): void {
			cachedLines = undefined;
			tui.requestRender();
		}

		function handleNavigation(data: string): boolean {
			if (matchesKey(data, Key.up)) {
				if (visible.length > 0) selected = (selected - 1 + visible.length) % visible.length;
				return true;
			}
			if (matchesKey(data, Key.down)) {
				if (visible.length > 0) selected = (selected + 1) % visible.length;
				return true;
			}
			if (matchesKey(data, Key.pageUp)) {
				selected = Math.max(0, selected - maxListLines);
				return true;
			}
			if (matchesKey(data, Key.pageDown)) {
				selected = Math.min(visible.length - 1, selected + maxListLines);
				return true;
			}
			if (matchesKey(data, Key.enter)) {
				const row = visible[selected];
				if (row) {
					done(row.value);
					return true;
				}
			}
			return false;
		}

		function handleInput(data: string): void {
			if (matchesKey(data, Key.escape)) {
				done(null);
				return;
			}
			if (handleNavigation(data)) {
				refresh();
				return;
			}
			search.handleInput(data);
			recompute(search.getValue());
			refresh();
		}

		function renderRow(row: Row, isSelected: boolean, width: number): string {
			const prefix = isSelected ? theme.fg("accent", "→ ") : "  ";
			const pane = theme.fg("muted", `  [${row.pane}]`);
			const labelWidth = Math.max(1, width - visibleWidth(prefix) - visibleWidth(pane));
			const label = truncateToWidth(row.label, labelWidth, "…");
			return isSelected ? theme.fg("accent", `${prefix}${label}`) + pane : prefix + label + pane;
		}

		function renderList(rw: number, lines: string[]): void {
			if (visible.length === 0) {
				lines.push(theme.fg("warning", "  No matching agents"));
				return;
			}
			const items = buildItems(visible);
			const selectedValue = visible[selected]?.value;
			let selItem = 0;
			for (let i = 0; i < items.length; i++) {
				const item = items[i];
				if (item.kind === "row" && item.row.value === selectedValue) {
					selItem = i;
					break;
				}
			}
			let start = Math.max(0, Math.min(selItem - Math.floor(maxListLines / 2), items.length - maxListLines));
			const end = Math.min(start + maxListLines, items.length);
			start = Math.max(0, end - maxListLines);
			for (let i = start; i < end; i++) {
				const item = items[i];
				if (item.kind === "header") {
					lines.push(theme.fg("accent", `▾ ${item.label}`));
				} else {
					lines.push(renderRow(item.row, item.row.value === selectedValue, rw));
				}
			}
			if (start > 0 || end < items.length) lines.push(theme.fg("dim", `  (${selected + 1}/${visible.length} targets)`));
		}

		function render(width: number): string[] {
			if (cachedLines) return cachedLines;
			const rw = Math.max(1, width);
			const lines: string[] = [];
			lines.push(theme.fg("accent", "─".repeat(rw)));
			lines.push(...wrapTextWithAnsi(theme.fg("accent", `Send last output to: (${all.length} targets, type to filter)`), rw));
			lines.push("");
			lines.push(...search.render(Math.max(1, rw - 2)).map((l) => ` ${l}`));
			lines.push("");
			renderList(rw, lines);
			lines.push("");
			lines.push(
				...wrapTextWithAnsi(
					theme.fg("dim", "Type to fuzzy-filter • ↑↓ navigate • PgUp/PgDn page • Enter select • Esc cancel"),
					rw
				)
			);
			lines.push(theme.fg("accent", "─".repeat(rw)));
			cachedLines = lines;
			return lines;
		}

		return {
			render,
			handleInput,
			invalidate: () => {
				cachedLines = undefined;
			},
		};
	});
}

async function relayModal(
	ctx: ExtensionContext,
	target: RelayTarget,
	output: string
): Promise<{ note: string; inject: boolean } | null> {
	const previewLines = output.split("\n");

	return ctx.ui.custom<{ note: string; inject: boolean } | null>((tui, theme, _kb, done) => {
		const editorTheme: EditorTheme = {
			borderColor: (s) => theme.fg("accent", s),
			selectList: {
				selectedPrefix: (t) => theme.fg("accent", t),
				selectedText: (t) => theme.fg("accent", t),
				description: (t) => theme.fg("muted", t),
				scrollInfo: (t) => theme.fg("dim", t),
				noMatch: (t) => theme.fg("warning", t),
			},
		};
		const editor = new Editor(tui, editorTheme);
		let cachedLines: string[] | undefined;

		editor.onSubmit = (value) => {
			done({ note: value, inject: false });
		};

		function refresh(): void {
			cachedLines = undefined;
			tui.requestRender();
		}

		function handleInput(data: string): void {
			if (matchesKey(data, Key.escape)) {
				done(null);
				return;
			}
			if (matchesKey(data, "ctrl+j") || matchesKey(data, "ctrl+enter")) {
				done({ note: editor.getText(), inject: true });
				return;
			}
			editor.handleInput(data);
			refresh();
		}

		function render(width: number): string[] {
			if (cachedLines) return cachedLines;
			const rw = Math.max(1, width);
			const lines: string[] = [];
			function pushWrapped(text: string): void {
				lines.push(...wrapTextWithAnsi(text, rw));
			}
			lines.push(theme.fg("accent", "─".repeat(rw)));
			pushWrapped(theme.fg("accent", `Send last output to: ${target.label}`));
			lines.push("");
			pushWrapped(theme.fg("muted", `Last output (${previewLines.length} lines):`));
			const shown = previewLines.length > 15 ? [...previewLines.slice(previewLines.length - 15), "…"] : previewLines;
			for (const line of shown) pushWrapped(theme.fg("text", line));
			lines.push("");
			pushWrapped(theme.fg("muted", "Note / instruction (Enter to send):"));
			for (const line of editor.render(Math.max(1, rw - 2))) {
				lines.push(` ${line}`);
			}
			lines.push("");
			pushWrapped(
				theme.fg("dim", "Enter = send • Ctrl+j = send + bring back other tab's reply into this session • Esc = cancel")
			);
			lines.push(theme.fg("accent", "─".repeat(rw)));
			cachedLines = lines;
			return lines;
		}

		return {
			render,
			handleInput,
			invalidate: () => {
				cachedLines = undefined;
			},
		};
	});
}

async function runSend(ctx: ExtensionContext, pi: ExtensionAPI): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("The relay picker requires Pi TUI; use send_to_session with an explicit target here", "warning");
		return;
	}
	if (!isInHerdr()) {
		ctx.ui.notify("Not running inside a herdr-managed pane (HERDR_ENV=1 + HERDR_SOCKET_PATH required).", "error");
		return;
	}
	const output = getLastAgentOutput(ctx);
	if (!output) {
		ctx.ui.notify("No recent assistant output found to send.", "warning");
		return;
	}
	const { targets, warnings } = await listRelayTargets();
	if (targets.length === 0) {
		const why = warnings.length ? ` (${warnings[0]})` : "";
		ctx.ui.notify(`No other herdr agents found to send to.${why}`, "warning");
		return;
	}
	if (warnings.length > 0) {
		ctx.ui.notify(`Some targets skipped: ${warnings.join(" • ")}`.slice(0, 300), "warning");
	}
	const chosen = await fuzzyTargetPicker(ctx, targets);
	if (!chosen) return;
	const target = targets.find((t) => t.key === chosen);
	if (!target) return;

	const result = await relayModal(ctx, target, output);
	if (!result) {
		ctx.ui.notify("Cancelled.", "info");
		return;
	}

	const message = composeRelayMessage(result.note, output);
	try {
		if (result.inject) {
			await injectResponseBack(ctx, pi, target, message);
		} else {
			await herdr([...relayMachineArgs(target), "agent", "prompt", target.paneId, message], { timeout: 120_000 });
			ctx.ui.notify(`Sent to ${target.label}.`, "info");
		}
	} catch (err) {
		ctx.ui.notify(`Send failed: ${(err as Error)?.message ?? err}`, "error");
	}
}

/**
 * Send a prompt to the target, wait for it to settle, read its recent output,
 * and feed that response back into the *sending* session as a steer/follow-up.
 */
async function injectResponseBack(ctx: ExtensionContext, pi: ExtensionAPI, target: RelayTarget, message: string): Promise<void> {
	const machineArgs = relayMachineArgs(target);
	ctx.ui.notify(`Sent to ${target.label}; waiting for its response…`, "info");
	try {
		await herdr([...machineArgs, "agent", "prompt", target.paneId, message, "--wait", "--timeout", "600000"], {
			timeout: 660_000,
		});
	} catch (err) {
		ctx.ui.notify(
			`Prompt delivered to ${target.label} but waiting failed: ${(err as Error)?.message ?? err}. Still reading its output.`,
			"warning"
		);
	}

	const raw = await herdrRaw(
		[...machineArgs, "agent", "read", target.paneId, "--source", "recent", "--lines", "300", "--format", "text"],
		{ timeout: 60_000 }
	);
	const response = raw.trim();
	if (!response) {
		ctx.ui.notify(`Could not read a response from ${target.label}.`, "warning");
		return;
	}
	const responseTail = response.length > 6000 ? `${response.slice(-6000)}\n…(truncated)` : response;
	pi.sendUserMessage(`Response from ${target.label} (relayed from this tab's last output):\n\n${responseTail}`, {
		deliverAs: "followUp",
	});
	ctx.ui.notify(`Injected ${target.label}'s response into this session.`, "info");
}

// --- subagent close / reset helpers -----------------------------------

function resolveTracked(token: string): TrackedSubagent | undefined {
	if (!currentState) return undefined;
	const t = currentState.subagents[token];
	if (t) return t;
	return Object.values(currentState.subagents).find((x) => x.name.endsWith(token));
}

async function closeSubagent(ctx: ExtensionContext, token: string): Promise<void> {
	const t = resolveTracked(token);
	if (!t) {
		ctx.ui.notify(`No subagent "${token}" is tracked by this session. See /subagent list.`, "error");
		return;
	}
	let tabId = t.tabId;
	try {
		if (!tabId) {
			const res = await herdr(["agent", "get", t.name]);
			tabId = res?.result?.tab_id ?? res?.tab_id ?? tabId;
		}
	} catch {
		// fall through: tabId may still be tracked
	}
	if (!tabId) {
		ctx.ui.notify(`Could not resolve a tab id for ${t.name} to close.`, "error");
		return;
	}
	await herdr(["tab", "close", tabId]);
	t.gone = true;
	recordOutcome(t, "closed");
	persistState();
	try {
		piNotify(ctx, `Subagent ${t.name} (${t.label}) was closed by the user.`);
	} catch {
		// ignore
	}
	ctx.ui.notify(`Closed subagent ${t.name} (tab ${tabId}).`, "info");
	stopNotifyTimer();
}

async function resetSubagent(ctx: ExtensionContext, token: string, instruction?: string): Promise<void> {
	const t = resolveTracked(token);
	if (!t) {
		ctx.ui.notify(`No subagent "${token}" is tracked by this session. See /subagent list.`, "error");
		return;
	}
	try {
		// interrupt current work if busy
		const status = t.status ?? (await fetchAgentStatusMap()).get(t.name);
		if (status === "working" || status === "blocked" || status === "unknown") {
			await herdr(["agent", "send-keys", t.name, "ctrl+c"]);
		}
		await herdr(["agent", "wait", t.name, "--until", "idle", "--timeout", "120000"]);
	} catch {
		// ignore; still mark reset
	}
	t.status = "idle";
	t.done = false;
	t.notified = false;
	t.gone = false;
	persistState();
	if (instruction) {
		await herdr(["agent", "prompt", t.name, subagentTaskPrompt(instruction, { label: t.label })]);
		t.status = "working";
		persistState();
		startNotifyTimer(ctx);
		ctx.ui.notify(`Reset ${t.name} and re-prompted it.`, "info");
	} else {
		ctx.ui.notify(`Reset ${t.name} to idle; it can take a new task.`, "info");
	}
}

function piNotify(ctx: ExtensionContext, text: string): void {
	// attempt to feed a user message so the agent knows what happened
	try {
		piRef.sendUserMessage(text, { deliverAs: "followUp" });
	} catch {
		// print/RPC mode: nothing to inject into
		ctx.ui.notify(text, "info");
	}
}

let piRef: ExtensionAPI;

// --- Subagent settings as runtime policy (owner 2026-12-07, Subagents panel) ---

/** The last live context, for effects (closing a subagent) requested by a remote client. */
let policyCtx: ExtensionContext | undefined;

function policyInputs(): PolicyInputs {
	const config = loadConfig();
	const session: PolicyValues = {
		allowMode: sessionAllowMode(config),
		autoDecision: sessionAutoDecision(config),
		allowedModels: effectiveAllowlist(config).patterns,
		allowedKinds: sessionAllowedKinds(config),
		maxSubagents: sessionMaxSubagents(config),
		confirmTimeoutMs: sessionConfirmTimeout(config),
	};
	const defaults: PolicyValues = {
		allowMode: config.allowMode,
		autoDecision: config.autoDecision,
		allowedModels: config.allowedModels,
		allowedKinds: config.allowedKinds,
		maxSubagents: config.maxSubagents,
		confirmTimeoutMs: normalizeConfirmTimeoutMs(config.confirmTimeoutMs),
	};
	const names = new Set<string>([
		...Object.keys(currentState?.loadouts ?? {}),
		...(sessionAllowGlobalLoadouts() ? Object.keys(config.loadouts ?? {}) : []),
	]);
	const loadouts = [...names]
		.map((name) => ({ name, def: resolveLoadout(name, config) }))
		.filter((entry): entry is { name: string; def: PresetLoadout } => entry.def !== undefined)
		.map(({ name, def }) => ({ name, models: [...def.models], allowMode: def.mode ?? null }));
	const subagents = Object.values(currentState?.subagents ?? {})
		.filter((t) => !t.gone)
		.sort((a, b) => b.spawnedAt - a.spawnedAt)
		.map((t) => ({
			name: t.name,
			label: t.label,
			kind: t.kind ?? "pi",
			model: t.model,
			state: t.done
				? ("finished" as const)
				: t.status === "working"
					? ("working" as const)
					: t.status
						? ("idle" as const)
						: ("unknown" as const),
			startedAtMs: Number.isFinite(t.spawnedAt) ? t.spawnedAt : null,
		}));
	return { generation: workInstance, enabled: config.enabled, session, defaults, loadouts, subagents };
}

/** Herdr's supported kinds, read once a minute at most; undefined when Herdr cannot say. */
let herdrKindCache: { at: number; kinds: string[] | undefined } | undefined;
async function installedKinds(): Promise<string[] | undefined> {
	if (herdrKindCache && Date.now() - herdrKindCache.at < 60_000) return herdrKindCache.kinds;
	let kinds: string[] | undefined;
	try {
		kinds = herdrKinds(await herdrRaw(["agent", "start", "--help"], { timeout: 3000 }));
	} catch {
		kinds = undefined;
	}
	herdrKindCache = { at: Date.now(), kinds };
	return kinds;
}

async function readPolicy(): Promise<RuntimePermissionPolicy> {
	return project({ ...policyInputs(), installedKinds: await installedKinds() });
}

/** A widening waiting for the human; one at a time. */
let policyConfirmation: PrivateUiFlow | undefined;

/**
 * Revisioned write. Tightening applies now. A widening starts a protected confirmation and
 * returns the unchanged policy at once (the Runner's effect deadline is seconds, the human
 * may take a minute); it applies only on Allow and only if the settings did not move.
 */
async function applyPolicy(operation: PolicyApplyOperation): Promise<PolicyApplyResult> {
	const inputs = policyInputs();
	if (operation.expected.generation !== inputs.generation) return { kind: "rejected", code: "stale_generation" };
	if (operation.expected.revision !== revision(inputs)) return { kind: "rejected", code: "stale_revision" };
	const scoped = operation.scope === "defaults" ? inputs.defaults : inputs.session;
	const tracked = inputs.subagents.map((subagent) => subagent.name);
	const result = applyChanges(
		inputs.enabled,
		scoped,
		operation.changes,
		inputs.loadouts,
		tracked,
		acceptedKinds(await installedKinds())
	);
	if (result.kind === "rejected") return result;
	const wider = widenings({ enabled: inputs.enabled, values: scoped }, { enabled: result.enabled, values: result.values });
	if (wider.length === 0) {
		const applied = await commitPolicy(operation.scope, inputs, result);
		return applied ?? { kind: "ok", policy: await readPolicy() };
	}
	if (policyConfirmation) return { kind: "rejected", code: "policy_denied" };
	const flow = new PrivateUiFlow(piRef.events);
	policyConfirmation = flow;
	const where = operation.scope === "defaults" ? "for new Sessions" : "for this Session";
	void flow
		.ask(
			{
				kind: "choice",
				title: "Allow subagents more room?",
				message: `Change subagent settings ${where}: ${wider.join("; ")}.`.slice(0, 2000),
				timeoutMs: 60_000,
				options: [
					{ id: "allow", label: "Allow this change" },
					{ id: "deny", label: "Keep the current settings" },
				],
			},
			async () => ({ kind: "unavailable" })
		)
		.then(async (answer) => {
			// The settings must not have moved while the human was asked.
			if (answer.kind !== "choice" || answer.id !== "allow") return;
			const now = policyInputs();
			if (now.generation !== inputs.generation || revision(now) !== operation.expected.revision) return;
			await commitPolicy(operation.scope, now, result);
		})
		.catch(() => undefined)
		.finally(() => {
			flow.close();
			if (policyConfirmation === flow) policyConfirmation = undefined;
		});
	return { kind: "ok", policy: await readPolicy() };
}

/** Persist an accepted change; a failed close is the only refusal here. */
async function commitPolicy(
	scope: PolicyApplyOperation["scope"],
	inputs: PolicyInputs,
	result: Extract<ReturnType<typeof applyChanges>, { kind: "ok" }>
): Promise<PolicyApplyResult | undefined> {
	const config = loadConfig();
	config.enabled = result.enabled;
	const v = result.values;
	if (scope === "defaults") {
		Object.assign(config, {
			allowMode: v.allowMode,
			autoDecision: v.autoDecision,
			allowedModels: v.allowedModels,
			allowedKinds: v.allowedKinds,
			maxSubagents: v.maxSubagents,
			confirmTimeoutMs: v.confirmTimeoutMs,
		});
	} else {
		if (!currentState) currentState = { sessionId: "ephemeral", subagents: {} };
		const before = inputs.session;
		if (v.allowMode !== before.allowMode) currentState.allowMode = v.allowMode;
		if (v.autoDecision !== before.autoDecision) currentState.autoDecision = v.autoDecision;
		if (v.maxSubagents !== before.maxSubagents) currentState.maxSubagents = v.maxSubagents;
		if (v.confirmTimeoutMs !== before.confirmTimeoutMs) currentState.confirmTimeoutMs = v.confirmTimeoutMs;
		if (JSON.stringify(v.allowedKinds) !== JSON.stringify(before.allowedKinds)) currentState.allowedKinds = [...v.allowedKinds];
		if (JSON.stringify(v.allowedModels) !== JSON.stringify(before.allowedModels)) {
			clearForceLoadout();
			currentState.allowlist = [...v.allowedModels];
		}
		persistState();
	}
	saveConfig(config);
	for (const name of result.close) {
		if (!policyCtx) return { kind: "rejected", code: "engine_failure" };
		await closeSubagent(policyCtx, name);
	}
	return undefined;
}

export default function sessionTools(pi: ExtensionAPI) {
	piRef = pi;
	serveSubagentPolicy(pi.events, { read: readPolicy, apply: applyPolicy });
	let unsubscribeStatus: (() => void) | undefined;
	let observedSettings: string | undefined;
	let observedSession: string | undefined;
	const settingsChange = (ctx: ExtensionContext) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const config = loadConfig();
		const effective = effectiveAllowlist(config);
		// Registry availability/count/order are diagnostics, not permission edits.
		// Don't enumerate the registry here; full discovery belongs to introspection.
		const policy = {
			spawnEnabled: config.enabled,
			allowMode: sessionAllowMode(config),
			autoDecision: sessionAutoDecision(config),
			confirmTimeoutMs: sessionConfirmTimeout(config),
			maxSubagents: sessionMaxSubagents(config),
			loadout: currentState?.forceLoadout ?? null,
			allowlistSource: effective.source,
			allowlistPatterns: [...new Set(effective.patterns)].sort(),
			allowedKinds: [...new Set(sessionAllowedKinds(config))].sort(),
			allowGlobalLoadouts: sessionAllowGlobalLoadouts(),
			localLoadouts: Object.keys(currentState?.loadouts ?? {}).sort(),
			globalLoadouts: Object.keys(config.loadouts).sort(),
		};
		const fingerprint = JSON.stringify(policy);
		const changed = observedSession === sessionId && observedSettings !== undefined && observedSettings !== fingerprint;
		observedSession = sessionId;
		observedSettings = fingerprint;
		return changed
			? {
					customType: "subagent-settings-changed",
					content: fitText(
						`Subagent policy updated: spawning ${policy.spawnEnabled ? "on" : "off"}; mode ${policy.allowMode}; auto decision ${policy.autoDecision}; max ${policy.maxSubagents}. Allowed kinds: ${policy.allowedKinds.join(", ") || "none"}. Model scope: ${policy.allowlistPatterns.join(", ") || "none"}. Model eligibility does not imply backend availability. Full settings: self_reflection(info="all").`,
						1100
					),
					display: false,
				}
			: undefined;
	};

	pi.on("agent_start", (_event, ctx) => {
		if (currentSessionId === ctx.sessionManager.getSessionId()) publishOwnWork("working");
	});
	pi.on("agent_settled", (event, ctx) => {
		if (currentSessionId !== ctx.sessionManager.getSessionId()) return;
		const aborted = event && "aborted" in event && event.aborted === true;
		publishOwnWork(aborted ? "unknown" : pendingWake(currentSessionId) === false ? "settled" : "waiting");
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		ensureSessionState(ctx);
		const message = settingsChange(ctx);
		const boundary = forkBoundaryMessage(ctx);
		if (boundary) {
			if (message) boundary.content += `\n\n${message.content}`;
			return { message: boundary };
		}
		return message ? { message } : undefined;
	});

	pi.on("session_start", async (_event, ctx) => {
		policyCtx = ctx;
		stopNotifyTimer();
		try {
			loadSessionState(ctx);
			publishOwnWork(pendingWake(ctx.sessionManager.getSessionId()) === false ? "unknown" : "waiting");
		} catch {
			// ignore
		}
		// Single-shot print/json sessions must not retain event-loop handles.
		if (isLiveSession(ctx.hasUI, ctx.mode)) {
			startNotifyTimer(ctx);
			startEventSubscriber(pi);
		}
		observedSettings = undefined;
		observedSession = undefined;
		settingsChange(ctx);
		// Scheduled work lives in pi-schedule (`/schedule`), which reads the claim
		// file to decide whether project-scoped checks run here.
		publishCaptainStatus(ctx);
		unsubscribeStatus?.();
		const sessionId = ctx.sessionManager.getSessionId();
		unsubscribeStatus = pi.events?.on(STATUS_QUERY, (data: unknown) => {
			const query = data as StatusQuery;
			if (
				query?.version !== 1 ||
				query.sessionId !== sessionId ||
				typeof query.reply !== "function" ||
				!query.signal ||
				query.signal.aborted
			)
				return;
			query.reply(
				(async () => {
					const route = await resolveRoute(process.env, undefined, query.signal);
					if (currentState?.sessionId !== sessionId) throw new Error("Session changed during status query");
					const captain = captainSummary(ctx);
					return {
						id: "pi-session-tools",
						version: 1 as const,
						status: route.ready ? ("ok" as const) : ("unavailable" as const),
						details: {
							owner: route.owner,
							presentation: route.presentation,
							routeReason: route.reason,
							...settingsSnapshot(ctx),
							trackedSubagents: currentState ? Object.keys(currentState.subagents).length : 0,
							spawnBackend: route.owner === "herdr" && route.ready ? "herdr" : "unavailable",
							// Project captain: this session's claim for its cwd, if any. No
							// liveness probe here (a status query must stay cheap); the claim is
							// reported as recorded, /captain verifies it.
							captainClaimed: captain.claimed,
							captainSelf: captain.self,
							captainSessionId: captain.sessionId ?? null,
						},
					};
				})()
			);
		});
	});

	pi.on("session_shutdown", async () => {
		publishOwnWork("stopped");
		publishCaptainStatus(undefined);
		stopNotifyTimer();
		stopEventSubscriber();
		unsubscribeStatus?.();
		unsubscribeStatus = undefined;
	});

	const subagentTool = {
		name: "subagent",
		label: "Subagent",
		description:
			"Manage subagents. Default action 'spawn' delegates a task to a NEW subagent in a fresh herdr tab (kind + model + optional loadout). 'list' shows this session's subagents. 'info' returns the available compute/cost/privacy catalog. Spawning is gated by config (enabled/model/kind/allowance) and per-session settings (allow mode).",
		promptSnippet: "subagent: spawn a subagent (default), list this session's subagents, or get available compute/cost/privacy.",
		parameters: SubagentToolParamsSchema,
		outputSchema: subagentOutputSchema,
		executionMode: "sequential",

		async execute(
			_toolCallId,
			params: SubagentToolParams,
			_signal,
			_onUpdate,
			ctx,
			handoff?: { assertTarget: () => void; model?: string; kind: string; yolo: boolean; sourceContinues: boolean }
		): Promise<import("@earendil-works/pi-coding-agent").AgentToolResult<unknown>> {
			const action = params.action ?? "spawn";
			const independent = handoff?.sourceContinues === true;
			const sessionId = ctx.sessionManager.getSessionId();
			let partialEffects = false;
			let partialChild: { name: string; paneId: string; tabId?: string; model: string; kind: string; label: string } | undefined;
			let didStart = false;
			let startConfirmed = false;
			const assertActive = () => {
				_signal?.throwIfAborted();
				handoff?.assertTarget();
				if (currentState?.sessionId !== sessionId || ctx.sessionManager.getSessionId() !== sessionId)
					throw new Error("Subagent session changed; retry in the current session");
			};
			async function run(): Promise<import("@earendil-works/pi-coding-agent").AgentToolResult<unknown>> {
				ensureSessionState(ctx);
				assertActive();
				const config = loadConfig();
				const catalog = loadCatalog(ctx.cwd);

				if (action === "info") {
					const digest = buildCatalogDigest(catalog);
					const names = Object.keys(catalog.loadouts ?? {}).join(", ");
					return {
						content: [
							{
								type: "text",
								text: digest
									? `Available compute:\n${digest}${names ? `\n\nLoadouts: ${names}` : ""}`
									: "No model catalog configured.",
							},
						],
						details: { action, catalog },
					};
				}

				if (action === "list") {
					const subs = currentState ? Object.values(currentState.subagents) : [];
					const lines = subs.length
						? subs.map((t) => `  ${t.name} — ${t.status ?? "unknown"}${t.model ? ` (${t.model})` : ""}`).join("\n")
						: "No subagents spawned by this session.";
					return {
						content: [{ type: "text", text: `Subagents (${subs.length}):\n${lines}` }],
						details: { action, subagents: subs },
					};
				}

				// ---- spawn ----
				const route = await resolveRoute(process.env, undefined, _signal);
				if (!route.ready || route.owner !== "herdr") {
					throw new Error(
						!route.ready
							? route.reason
							: `Subagent lifecycle is not yet implemented for ${route.owner}; no backend fallback was attempted.`
					);
				}
				if (!isInHerdr()) {
					return {
						content: [
							{
								type: "text",
								text: "Error: not running inside a herdr-managed pane (HERDR_ENV=1 + HERDR_SOCKET_PATH required).",
							},
						],
						details: { spawned: false },
					};
				}
				if (!config.enabled) {
					return {
						content: [
							{
								type: "text",
								text: "Error: subagent spawning is DISABLED (config 'enabled' is false). Run /subagent on to allow it.",
							},
						],
						details: { spawned: false },
					};
				}
				if (!params.task) {
					return { content: [{ type: "text", text: "Error: 'task' is required to spawn." }], details: { spawned: false } };
				}

				const kind = handoff?.kind ?? params.kind ?? catalog.policy?.defaultKind ?? "pi";
				let model = params.model;

				if (handoff) {
					// A manual continuation uses its command-pinned CLI/model intent,
					// not delegation policy or public parameter overrides. The intent is fenced.
					model = await resolveHandoffLaunchModel(kind, handoff.model, ctx.model, () =>
						herdrRaw(["agent", "start", "--help"], { timeout: 3000 })
					);
				} else if (params.loadout) {
					const ids = new Set(resolveLoadoutModelIds(catalog, params.loadout));
					const kinds = new Set(resolveLoadoutKinds(catalog, params.loadout));
					if (!model) model = `${ctx.model?.provider ?? ""}/${ctx.model?.id ?? ""}`;
					const allowed = kind === "pi" ? ids.has(model) : ids.size === 0 ? kinds.has(kind) : false;
					if (!allowed) {
						return {
							content: [
								{
									type: "text",
									text: `Error: (model "${model}", kind "${kind}") not allowed by loadout "${params.loadout}". Allowed models: ${[...ids].join(", ") || "(none)"}; kinds: ${[...kinds].join(", ") || "(none)"}.`,
								},
							],
							details: { spawned: false },
						};
					}
				} else {
					if (!model) model = `${ctx.model?.provider ?? ""}/${ctx.model?.id ?? ""}`;
					const eff = effectiveAllowlist(config);
					if (!allowedBy(eff.patterns, model)) {
						return {
							content: [
								{
									type: "text",
									text: `Error: model "${model}" is not in the allowlist (${eff.source}). Allowed: ${eff.patterns.join(", ") || "(none)"}.`,
								},
							],
							details: { spawned: false },
						};
					}
					if (kind !== "pi" && !sessionAllowedKinds(config).includes(kind)) {
						return {
							content: [
								{
									type: "text",
									text: `Error: kind "${kind}" is not allowed (allowedKinds: ${sessionAllowedKinds(config).join(", ")}). Add it to subagent-config.json or pick a loadout.`,
								},
							],
							details: { spawned: false },
						};
					}
				}

				const maxN = sessionMaxSubagents(config);
				const active = await countSubagents();
				if (maxN > 0 && active >= maxN) {
					return {
						content: [
							{
								type: "text",
								text: `Error: subagent allowance reached (${active}/${maxN}). Run /subagent max <n> to raise it, or /subagent close <name> to free a slot.`,
							},
						],
						details: { spawned: false },
					};
				}

				const cwd = params.cwd ?? ctx.cwd;
				if (!route.workspaceId)
					throw new Error("Cannot determine spawning pane's workspace; refusing focused-workspace fallback.");
				const workspaceId = route.workspaceId;
				const parentSessionId = sessionIdOf(ctx);
				const sessionId = randomUUID();
				const title = params.tabLabel ?? (params.task.replace(/\s+/g, " ").slice(0, 80).trim() || "Subagent");
				const baseLabel = buildSubagentSessionName(title, sessionId, cwd);
				const label = handoff ? baseLabel.replace(/^\[sub\]/, "[handoff]") : baseLabel;
				const tabLabel = config.tabLabelStyle === "session" ? label : stripReadableIdSuffix(label);
				const detail = `Tab: ${tabLabel}\nKind: ${kind}\nModel: ${model}\nCwd: ${cwd}\n\nTask:\n${params.task.slice(0, 400)}${params.task.length > 400 ? "\n…" : ""}`;
				assertActive();
				// Only the internal, live request-bound handoff callback carries the
				// user's /handoff authorization. Public subagent params cannot set it.
				const approval: SpawnDecision = handoff
					? { ok: true }
					: await approveSpawn({ ...ctx, signal: _signal ?? ctx.signal }, config, detail, kind === "pi", pi.events);
				assertActive();
				if (!approval.ok) {
					return { content: [{ type: "text", text: "Spawn cancelled by the user." }], details: { spawned: false } };
				}
				if (approval.model) model = approval.model;

				const name = independent ? `handoff-${sessionId.slice(0, 8)}` : randomName();
				let paneId: string | undefined;
				let tabId: string | undefined;
				let startRes: { error?: unknown; result?: { agent?: { name?: string } } } | undefined;
				try {
					assertActive();
					const liveRoute = await resolveRoute(process.env, undefined, _signal);
					assertActive();
					if (!liveRoute.ready || liveRoute.owner !== "herdr" || liveRoute.workspaceId !== workspaceId)
						throw new Error("Spawning workspace changed during approval; retry from the active parent session.");
					// Once dispatched, a lost response cannot establish effects:none.
					partialEffects = true;
					const tabRes = await herdr(
						[
							"tab",
							"create",
							"--workspace",
							workspaceId,
							"--label",
							tabLabel,
							"--cwd",
							cwd,
							"--no-focus",
							...subagentSshEnvArgs(),
						],
						{ signal: _signal }
					);
					paneId = tabRes?.result?.root_pane?.pane_id;
					tabId = tabRes?.result?.tab?.tab_id;
					if (!paneId) {
						return {
							content: [
								{ type: "text", text: `Error: herdr tab create failed. Response: ${JSON.stringify(tabRes).slice(0, 500)}` },
							],
							details: { spawned: false },
						};
					}

					// A fresh root pane is only startable once its shell sits at its
					// interactive prompt; herdr rejects too-early attempts with
					// agent_pane_busy. startAgentWithRetry absorbs that race.
					const startArgs =
						kind === "pi"
							? ["--", "--model", model, "--session-id", sessionId, "--name", label]
							: nativeHandoffArgs(handoff?.model, kind, handoff?.yolo);
					assertActive();
					partialChild = { name, paneId, tabId, model, kind, label };
					startRes = await startAgentWithRetry(
						["agent", "start", name, "--kind", kind, "--pane", paneId, ...startArgs],
						AGENT_START_ATTEMPTS,
						{ signal: _signal, assertActive }
					);
					startConfirmed = isConfirmedAgentStart(startRes, name, paneId);
					didStart = startConfirmed;
				} catch (err) {
					const e = err as Error & { stderr?: string };
					const detail = e?.stderr?.trim() || e?.message || "unknown error";
					return {
						content: [{ type: "text", text: `Error: herdr subagent dispatch failed: ${detail.slice(0, 500)}` }],
						details: { spawned: false },
					};
				}
				if (!paneId || !startConfirmed) {
					return {
						content: [
							{
								type: "text",
								text: `Error: herdr agent start was not confirmed for ${name} on ${paneId}; the spawned Session is unknown, not started. Response: ${JSON.stringify(startRes).slice(0, 500)}`,
							},
						],
						details: { spawned: false },
					};
				}

				assertActive();
				if (!independent) {
					// Only tracked Pi launches get a native delegation edge from confirmed IDs.
					const delegation = kind === "pi" ? createLaunchDelegation(parentSessionId, sessionId, Date.now()) : undefined;
					trackSubagent(ctx, {
						name,
						paneId,
						tabId,
						model,
						kind,
						label,
						cwd,
						spawnedAt: Date.now(),
						status: "idle",
						...(delegation ? { delegation } : {}),
					});
				}

				assertActive();
				const taskPrompt = handoff ? params.task : subagentTaskPrompt(params.task, { label });
				const promptRes = await herdr(["agent", "prompt", name, taskPrompt], { signal: _signal });
				const promptOk = !promptRes?.error && (!handoff || promptRes?.result?.type === "agent_prompted");
				if (!independent) startNotifyTimer(ctx);
				const subject = independent ? "Independent session" : "Subagent";
				if (!promptOk) {
					return {
						content: [
							{
								type: "text",
								text: `${subject} started but prompt submit reported an error (${JSON.stringify(promptRes).slice(0, 300)}). It may still be idle; read it via: herdr agent read ${name}`,
							},
						],
						details: { spawned: true, promptSubmitted: false, name, tabId, paneId, kind, model },
					};
				}

				const started = independent ? "Independent session started" : "Subagent spawned";
				return {
					content: [
						{
							type: "text",
							text: `${started} and task submitted.\n\n  session: ${label}\n  agent: ${name}\n  kind: ${kind}\n  model: ${model}\n  tab:  ${tabId}\n  pane: ${paneId}\n  cwd:  ${cwd}${independent ? "" : `\n\nYou will be notified here automatically when it finishes.\nMonitor: herdr agent read ${name} --format text\nWait:   herdr agent wait ${name} --until idle`}`,
						},
					],
					details: { spawned: true, promptSubmitted: true, name, tabId, paneId, kind, model },
				};
			}
			try {
				const result = await run();
				if (partialEffects && result.details && typeof result.details === "object")
					result.details = {
						...result.details,
						partialEffects,
						...(partialChild ? { partialChild } : {}),
						...(didStart ? { spawned: true, ...partialChild } : {}),
					};
				if (_signal?.aborted && result.details && typeof result.details === "object")
					result.details = { ...result.details, errorCode: "cancelled" };
				return subagentResult(action, result);
			} catch (error) {
				if (action !== "spawn") throw error;
				return subagentResult(action, {
					content: [
						{ type: "text", text: (error instanceof Error ? error.message : "Subagent operation failed").slice(0, 1600) },
					],
					details: {
						spawned: didStart,
						partialEffects,
						...(_signal?.aborted ? { errorCode: "cancelled" } : {}),
						...(partialChild ? { partialChild, ...partialChild } : {}),
					},
				});
			}
		},
	} satisfies ToolDefinition<typeof SubagentToolParamsSchema>;
	pi.registerTool(subagentTool);
	registerHandoff(pi, {
		preflight: async (ctx, mode, model, kind = "pi") => {
			if (mode === "current_tab") return; // normal Pi session replacement, no child spawn
			const route = await resolveRoute(process.env);
			if (!route.ready || route.owner !== "herdr")
				throw new Error(`Handoff requires the existing Herdr spawn backend: ${route.reason}`);
			if (!loadConfig().enabled) throw new Error("Spawning is disabled. Run /subagent on before /handoff.");
			await resolveHandoffLaunchModel(kind, model, ctx.model, () => herdrRaw(["agent", "start", "--help"], { timeout: 3000 }));
			ensureSessionState(ctx);
		},
		spawn: (params, ctx, signal, assertTarget) =>
			subagentTool.execute(`handoff-${randomUUID()}`, params, signal, undefined, ctx, {
				assertTarget,
				model: params.model,
				kind: params.kind,
				yolo: params.yolo,
				sourceContinues: params.sourceContinues,
			}),
	});

	// ---- /subagent command: config + per-session settings + status ----
	pi.registerCommand("subagent", {
		description:
			"Manage subagent delegation: on/off, per-session allow mode (auto/confirm/timeout), auto decision, allowance, close/reset, model picker + loadouts, status.",
		handler: async (args, ctx) => {
			ensureSessionState(ctx);
			const argv = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const commandSession = ctx.sessionManager.getSessionId();
			if (observedSettings === undefined) settingsChange(ctx);
			try {
				const config = loadConfig();

				if (argv[0] === "on") {
					config.enabled = true;
					saveConfig(config);
					ctx.ui.notify("Subagent spawning enabled.", "info");
					return;
				}
				if (argv[0] === "off") {
					config.enabled = false;
					saveConfig(config);
					ctx.ui.notify("Subagent spawning disabled.", "info");
					return;
				}
				if (argv[0] === "mode") {
					const mode = asAllowMode(argv[1]);
					if (!mode) {
						ctx.ui.notify("Usage: /subagent mode <auto|confirm|timeout>", "error");
						return;
					}
					if (currentState) currentState.allowMode = mode;
					if (mode === "auto") {
						config.enabled = true;
						saveConfig(config);
					}
					persistState();
					ctx.ui.notify(`This session's allow mode: ${mode}${mode === "auto" ? "; spawning enabled" : ""}`, "info");
					return;
				}
				if (argv[0] === "confirm" || argv[0] === "noconfirm") {
					const mode: AllowMode = argv[0] === "confirm" ? "confirm" : "auto";
					if (currentState) currentState.allowMode = mode;
					if (mode === "auto") {
						config.enabled = true;
						saveConfig(config);
					}
					persistState();
					ctx.ui.notify(`This session's allow mode: ${mode}`, "info");
					return;
				}
				if (argv[0] === "decide") {
					const d = asAutoDecision(argv[1]);
					if (!d) {
						ctx.ui.notify("Usage: /subagent decide <allow|deny>", "error");
						return;
					}
					if (currentState) currentState.autoDecision = d;
					persistState();
					ctx.ui.notify(`On timeout, this session will auto-${d}.`, "info");
					return;
				}
				if (argv[0] === "timeout") {
					const ms = Number.parseInt(argv[1] ?? "", 10);
					if (!Number.isFinite(ms) || ms < 0) {
						ctx.ui.notify("Usage: /subagent timeout <ms> (e.g. 30000; 0 = wait indefinitely)", "error");
						return;
					}
					if (ms > CONFIRM_WAIT_CEILING_MS) {
						ctx.ui.notify(`Timeout capped at ${CONFIRM_WAIT_CEILING_MS}ms.`, "error");
						return;
					}
					if (currentState) currentState.confirmTimeoutMs = ms;
					persistState();
					ctx.ui.notify(
						`Spawn confirms wait at most ${ms === 0 ? "indefinitely (0)" : `${ms}ms`}; confirm mode auto-denies on expiry.`,
						"info"
					);
					return;
				}
				if (argv[0] === "max") {
					if (argv[1] === "default") {
						if (currentState) currentState.maxSubagents = undefined;
						persistState();
						ctx.ui.notify(`This session falls back to the default allowance (${config.maxSubagents}).`, "info");
						return;
					}
					const n = Number.parseInt(argv[1] ?? "", 10);
					if (!Number.isFinite(n) || n < 0) {
						ctx.ui.notify("Usage: /subagent max <n> (0 = unlimited) or /subagent max default", "error");
						return;
					}
					if (currentState) currentState.maxSubagents = n;
					persistState();
					ctx.ui.notify(`This session's allowance: ${n}${n === 0 ? " (unlimited)" : ""}.`, "info");
					return;
				}
				if (argv[0] === "list") {
					await listSubagents(ctx);
					return;
				}
				if (argv[0] === "history") {
					await showSubagentHistory(ctx);
					return;
				}
				if (argv[0] === "close") {
					if (!argv[1]) {
						ctx.ui.notify("Usage: /subagent close <name>", "error");
						return;
					}
					await closeSubagent(ctx, argv[1]);
					return;
				}
				if (argv[0] === "reset") {
					if (!argv[1]) {
						ctx.ui.notify("Usage: /subagent reset <name> [task]", "error");
						return;
					}
					await resetSubagent(ctx, argv[1], argv.slice(2).join(" ") || undefined);
					return;
				}
				if (argv[0] === "models") {
					await handleModelsCommand(ctx, config, argv.slice(1));
					return;
				}
				if (argv[0] === "catalog") {
					await handleCatalogCommand(ctx, config, argv.slice(1));
					return;
				}

				// default: status
				const active = await countSubagents();
				const mode = sessionAllowMode(config);
				const decision = sessionAutoDecision(config);
				const timeout = sessionConfirmTimeout(config);
				const maxN = sessionMaxSubagents(config);
				const tracked = currentState ? Object.keys(currentState.subagents).length : 0;
				const eff = effectiveAllowlist(config);
				const waitLabel = timeout === 0 ? "unbounded (0)" : `${timeout}ms`;
				const modeLabel =
					mode === "timeout" ? `auto-${decision} after ${waitLabel}` : mode === "confirm" ? `auto-deny after ${waitLabel}` : "";
				ctx.ui.notify(
					[
						`Subagent config: enabled=${config.enabled}`,
						`allowMode=${mode}${modeLabel ? ` (${modeLabel})` : ""}`,
						`max=${maxN}${maxN === 0 ? " (unlimited)" : ""}`,
						`kinds=${sessionAllowedKinds(config).join(",")}`,
						`tabLabelStyle=${config.tabLabelStyle}`,
						`active=${active}`,
						`tracked=${tracked}`,
						`Allowlist [${eff.source}]: ${eff.patterns.length ? eff.patterns.join(", ") : "(all)"}`,
						`Loadouts: local=${Object.keys(currentState?.loadouts ?? {}).join(", ") || "(none)"} | global=${Object.keys(config.loadouts).join(", ") || "(none)"}${sessionAllowGlobalLoadouts() ? "" : " [global off]"}${currentState?.forceLoadout ? ` | force=${currentState.forceLoadout}` : ""}`,
					].join("\n"),
					"info"
				);
			} finally {
				if (ctx.sessionManager.getSessionId() === commandSession && currentSessionId === commandSession) {
					const message = settingsChange(ctx);
					if (message) pi.sendMessage(message, { triggerTurn: false, deliverAs: "followUp" });
				}
			}
		},
	});

	// ---- model catalog: derive entries from the scoped allowlist ----
	function handleCatalogCommand(ctx: ExtensionContext, config: SubagentConfig, rest: string[]): Promise<void> {
		return (async () => {
			if (rest[0] === "derive") {
				const tags = (rest[1] ?? "")
					.split(",")
					.map((t) => t.trim())
					.filter(Boolean);
				const eff = effectiveAllowlist(config);
				if (eff.patterns.length === 0) {
					ctx.ui.notify(
						"Allowlist is empty (all models allowed) — nothing scoped to derive from. Scope models first: /subagent models",
						"error"
					);
					return;
				}
				const registry = collectModels(ctx);
				if (registry.length === 0) {
					ctx.ui.notify("No models found in the registry; cannot derive catalog entries.", "warning");
					return;
				}
				const merged = loadCatalog(ctx.cwd);
				const result = deriveCatalogEntries(merged, registry, eff.patterns, tags);
				if (result.added.length === 0) {
					ctx.ui.notify(`Nothing to derive: all ${result.existingCount} scoped model(s) are already in the catalog.`, "info");
				} else {
					const p = resolveCatalogPath(config.catalogPath);
					const raw = loadCatalogFile(p) ?? { version: 1 };
					const out = { ...raw, models: [...(raw.models ?? []), ...result.added] };
					fs.mkdirSync(path.dirname(p), { recursive: true });
					fs.writeFileSync(p, `${JSON.stringify(out, null, 2)}\n`);
					ctx.ui.notify(
						`Catalog ${p}: added ${result.added.length} (${result.added.map((m) => `${m.provider}/${m.id}`).join(", ")}); ${result.existingCount} already present.${tags.length ? ` Tags: ${tags.join(", ")}.` : " No tags — edit the file to tag them."}`,
						"info"
					);
				}
				if (result.unmatched.length > 0) {
					ctx.ui.notify(`Allowlist patterns matching no registry model: ${result.unmatched.join(", ")}`, "warning");
				}
				return;
			}
			ctx.ui.notify("Usage: /subagent catalog derive [tag1,tag2] — derive catalog entries from the scoped allowlist", "info");
		})();
	}

	// ---- model allowlist + loadouts ----
	function handleModelsCommand(ctx: ExtensionContext, config: SubagentConfig, rest: string[]): Promise<void> {
		return (async () => {
			if (rest.length === 0 || rest[0] === "picker" || rest[0] === "select") {
				await openModelPicker(ctx, config);
				return;
			}
			if (rest[0] === "add" && rest[1]) {
				const list = ensureSessionAllowlist(config);
				list.push(rest[1]);
				clearForceLoadout();
				persistState();
				ctx.ui.notify(`Session allowlist pattern added: ${rest[1]}`, "info");
				return;
			}
			if (rest[0] === "remove" && rest[1]) {
				const list = ensureSessionAllowlist(config);
				if (currentState) currentState.allowlist = list.filter((p) => p !== rest[1]);
				clearForceLoadout();
				persistState();
				ctx.ui.notify(`Removed session allowlist pattern: ${rest[1]}`, "info");
				return;
			}
			if (rest[0] === "clear") {
				if (currentState) currentState.allowlist = [];
				clearForceLoadout();
				persistState();
				ctx.ui.notify("Session allowlist cleared (all models allowed).", "info");
				return;
			}
			if (rest[0] === "allow-global") {
				const v = rest[1];
				if (v !== "on" && v !== "off") {
					ctx.ui.notify("Usage: /subagent models allow-global <on|off>", "error");
					return;
				}
				if (currentState) currentState.allowGlobalLoadouts = v === "on";
				persistState();
				ctx.ui.notify(`Global loadouts ${v === "on" ? "allowed" : "disallowed"} for this session.`, "info");
				return;
			}
			if (rest[0] === "force") {
				const name = rest[1];
				if (!name || name === "off" || name === "none") {
					clearForceLoadout();
					persistState();
					ctx.ui.notify("Force cleared; the session uses its own allowlist.", "info");
					return;
				}
				const def = applyPresetToSession(name, config);
				if (!def) {
					ctx.ui.notify(`Loadout "${name}" is not resolvable (local first, then global if allowed).`, "error");
					return;
				}
				if (currentState) currentState.forceLoadout = name;
				persistState();
				ctx.ui.notify(`Session pinned to loadout "${name}": ${describePreset(def)}. Open the picker to override.`, "info");
				return;
			}
			if (rest[0] === "list") {
				const eff = effectiveAllowlist(config);
				const local = currentState?.loadouts ?? {};
				const global = config.loadouts ?? {};
				const force = currentState?.forceLoadout;
				const allowGlobal = sessionAllowGlobalLoadouts();
				ctx.ui.notify(
					[
						`Effective allowlist [${eff.source}]${eff.source === `loadout:${force}` ? " (forced)" : ""}: ${eff.patterns.length ? eff.patterns.join(", ") : "(all)"}`,
						`allow-global: ${allowGlobal ? "yes" : "no"}${force ? ` • force: ${force}` : ""}`,
						`Local loadouts: ${Object.keys(local).length ? Object.keys(local).join(", ") : "(none)"}`,
						`Global loadouts${allowGlobal ? "" : " [disabled]"}: ${Object.keys(global).length ? Object.keys(global).join(", ") : "(none)"}`,
					].join("\n"),
					"info"
				);
				return;
			}
			if (rest[0] === "loadout") {
				const action = rest[1];
				const name = rest[2];
				const scope = rest[3] === "global" ? "global" : "local";
				if (action === "save" && name) {
					const pats = effectiveAllowlist(config).patterns;
					if (scope === "global") {
						config.loadouts[name] = [...pats];
						saveConfig(config);
						ctx.ui.notify(`Saved global loadout "${name}" (${pats.length} pattern(s)).`, "info");
					} else {
						if (!currentState) currentState = { sessionId: "ephemeral", subagents: {} };
						if (!currentState.loadouts) currentState.loadouts = {};
						currentState.loadouts[name] = [...pats];
						persistState();
						ctx.ui.notify(`Saved local loadout "${name}" (${pats.length} pattern(s)).`, "info");
					}
					return;
				}
				if (action === "load" && name) {
					const def = applyPresetToSession(name, config);
					if (!def) {
						ctx.ui.notify(
							`No loadout named "${name}" (local first, then global if allowed). See /subagent models list.`,
							"error"
						);
						return;
					}
					clearForceLoadout();
					persistState();
					ctx.ui.notify(`Applied loadout "${name}": ${describePreset(def)}.`, "info");
					return;
				}
				if (action === "delete" && name) {
					if (scope === "global") {
						delete config.loadouts[name];
						saveConfig(config);
						ctx.ui.notify(`Deleted global loadout "${name}".`, "info");
					} else {
						if (currentState?.loadouts) delete currentState.loadouts[name];
						persistState();
						ctx.ui.notify(`Deleted local loadout "${name}".`, "info");
					}
					return;
				}
				if (action === "list") {
					const local = currentState?.loadouts ?? {};
					const global = config.loadouts ?? {};
					const localStr = Object.keys(local).length
						? Object.entries(local)
								.map(([k, v]) => `  ${k}: ${describePreset(normalizeLoadout(v))}`)
								.join("\n")
						: "  (none)";
					const globalStr = Object.keys(global).length
						? Object.entries(global)
								.map(([k, v]) => `  ${k}: ${describePreset(normalizeLoadout(v))}`)
								.join("\n")
						: "  (none)";
					ctx.ui.notify(`Local loadouts:\n${localStr}\n\nGlobal loadouts\n${globalStr}`, "info");
					return;
				}
				ctx.ui.notify("Usage: /subagent models loadout <save|load|delete|list> [name] [local|global]", "error");
				return;
			}
			ctx.ui.notify(
				"Usage: /subagent models [picker|add <glob>|remove <glob>|list|clear|allow-global <on|off>|force <name>|off|loadout <save|load|delete|list> [name] [local|global]]",
				"error"
			);
		})();
	}

	async function listSubagents(ctx: ExtensionContext): Promise<void> {
		const tracked = currentState ? Object.values(currentState.subagents) : [];
		if (tracked.length === 0) {
			ctx.ui.notify("This session has not spawned any subagents.", "info");
			return;
		}
		const lines = tracked.map((t) => {
			const state = t.gone ? "closed" : t.done ? "done" : (t.status ?? "unknown");
			const ended = t.endedAt ? ` · ended ${new Date(t.endedAt).toISOString().slice(0, 19).replace("T", " ")}` : "";
			return `${t.name}  [${state}]  ${t.label}  (${t.model})${ended}`;
		});
		const issue = projectionIssue ? `\n\nWARNING: ${projectionIssue}` : "";
		ctx.ui.notify(`Subagents spawned by this session:\n${lines.join("\n")}${issue}`, "info");
	}

	// ---- /subagent history: durable record of finished/closed subagents ----
	async function showSubagentHistory(ctx: ExtensionContext): Promise<void> {
		const hist = (currentState?.history ?? []).slice().sort((a, b) => b.endedAt - a.endedAt);
		if (hist.length === 0) {
			ctx.ui.notify("No finished/closed subagents recorded yet.", "info");
			return;
		}
		const lines = hist.map((h) => {
			const end = new Date(h.endedAt).toISOString().slice(0, 19).replace("T", " ");
			return `${h.name}  [${h.outcome}]  ${h.label}  (${h.model})  ended ${end}`;
		});
		ctx.ui.notify(`Finished/closed subagents (${hist.length}):\n${lines.join("\n")}`, "info");
	}

	// ---- /side and /btw: open the current session in its own new tab ----
	const registerSide = (name: string) => {
		pi.registerCommand(name, {
			description: `Fork the CURRENT session into a new Herdr tab or plain tmux window using the validated session route. Usage: /${name} [label] [--model M] [instruction...].`,
			handler: async (args, ctx) => {
				// parse: optional --model M, first bare token = label, rest = instruction
				const tokens = (args ?? "").trim().split(/\s+/).filter(Boolean);
				let model: string | undefined;
				let label: string;
				let instruction: string | undefined;

				const rest: string[] = [];
				let i = 0;
				while (i < tokens.length) {
					if (tokens[i] === "--model" && i + 1 < tokens.length) {
						model = tokens[i + 1];
						i += 2;
					} else {
						rest.push(tokens[i]);
						i++;
					}
				}

				if (rest.length === 0) {
					ctx.ui.notify(
						`Usage: /side [label] [--model M] [instruction...] — e.g. /side fix-bugs --model openai/gpt-5 "Fix the tests then report."`,
						"error"
					);
					return;
				}

				label = rest[0].replace(/[^a-zA-Z0-9 _\-.]/g, "-").slice(0, 40) || "side";
				instruction = rest.slice(1).join(" ") || undefined;

				try {
					const result = await openSideTab({ ctx, label, model, instruction });
					ctx.ui.notify(
						`Opened side session in its own tab.\n  agent: ${result.name}\n  tab: ${result.tabId}\n  pane: ${result.paneId}\nIt is forked from the current session (pi --fork); steer it any direction.`,
						"info"
					);
				} catch (err: any) {
					ctx.ui.notify(`Side tab failed: ${err?.message ?? err}`, "error");
				}
			},
		});
	};
	registerSide("side");
	registerSide("btw");

	pi.registerCommand("send", {
		description:
			"Send this agent's last response to another herdr tab, optionally with a note. Fuzzy-pick the target, type a note; Enter sends, Ctrl+j sends and brings back that tab's reply into this session as a follow-up (Esc cancels).",
		handler: async (_args, ctx) => {
			await runSend(ctx, pi);
		},
	});
	pi.registerCommand("relay", {
		description: "Alias of /send: copy this agent's last response and forward it to another herdr tab with an optional note.",
		handler: async (_args, ctx) => {
			await runSend(ctx, pi);
		},
	});

	// -----------------------------------------------------------------------
	// Project captain: one designated session per project (= cwd) for intake.
	// Advisory designation with liveness evidence, never a lock: exclusive input
	// ownership already exists in pi-tui-rpc's lease. Discovery and delivery
	// reuse this extension's herdr primitives (agent list / agent prompt).
	// -----------------------------------------------------------------------

	/** Sessions herdr reports, or undefined when herdr is unavailable here. */
	const captainPanes = async (): Promise<ProjectSession[] | undefined> => {
		try {
			return parseAgentList(await herdr(["agent", "list"]));
		} catch {
			return undefined;
		}
	};

	const captainSnapshot = async (
		ctx: ExtensionContext
	): Promise<{ claim?: CaptainClaim; verdict?: ReturnType<typeof judgeClaim>; sessions: ProjectSession[]; backend: string }> => {
		const claim = readClaim(ctx.cwd);
		const panes = await captainPanes();
		const selfPane = process.env.HERDR_PANE_ID;
		const sessions = panes ? projectSessions(panes, ctx.cwd, selfPane) : [];
		// Fall back to the branch record when no claim file exists (e.g. the claim
		// was written in another session and the file was cleaned up).
		const effective = claim ?? readCaptainEntry(ctx.sessionManager.getBranch());
		const verdict = effective
			? judgeClaim(
					effective,
					panes?.map((pane) => pane.paneId)
				)
			: undefined;
		const route = await resolveRoute(process.env);
		return { claim: effective, verdict, sessions, backend: route.owner };
	};

	const captainSummary = (ctx: ExtensionContext): ReturnType<typeof summarizeCaptain> =>
		summarizeCaptain(ctx.cwd, ctx.sessionManager.getSessionId());

	const recordCaptainEntry = (claim: CaptainClaim | null): void => {
		try {
			pi.appendEntry(
				CAPTAIN_ENTRY_TYPE,
				claim ?? { version: 1, project: "", sessionId: "", at: new Date().toISOString(), released: true }
			);
		} catch {
			// Branch history is best-effort; the claim file is the source of truth.
		}
	};

	/**
	 * Status badge: only the claim owner advertises. pi-schedule publishes its own
	 * "schedule" segment, so the captain badge never encodes scheduled work.
	 */
	const publishCaptainStatus = (ctx: ExtensionContext | undefined): void => {
		if (!ctx) return;
		try {
			const claim = readClaim(ctx.cwd);
			const mine = claim?.sessionId === ctx.sessionManager.getSessionId();
			ctx.ui.setStatus("captain", mine ? path.basename(ctx.cwd) || "project" : undefined);
		} catch {
			// status is cosmetic
		}
	};

	pi.registerCommand("captain", {
		description:
			"Designate this session as the project captain (intake owner for this working directory): /captain claim [label] · /captain release · /captain who · /captain route <text>",
		handler: async (args, ctx) => {
			const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const snapshot = await captainSnapshot(ctx);

			if (sub === "claim") {
				const label = rest.join(" ").trim() || "captain";
				const claim: CaptainClaim = {
					version: 1,
					project: path.resolve(ctx.cwd),
					sessionId: ctx.sessionManager.getSessionId(),
					at: new Date().toISOString(),
					label,
				};
				const sessionFile = ctx.sessionManager.getSessionFile();
				if (typeof sessionFile === "string" && sessionFile) claim.sessionFile = sessionFile;
				const paneId = process.env.HERDR_PANE_ID;
				if (paneId) claim.paneId = paneId;
				try {
					const file = writeClaim(claim);
					recordCaptainEntry(claim);
					publishCaptainStatus(ctx);
					// Visibility: the tab label is what the human and /send already show.
					if (paneId) {
						void herdr(["pane", "rename", paneId, `★ captain · ${path.basename(ctx.cwd) || "project"}`]).catch(() => {});
					}
					const previous = snapshot.claim;
					const handover =
						previous && previous.sessionId !== claim.sessionId
							? `\n  took over from ${previous.sessionId.slice(0, 8)}${previous.paneId ? ` (${previous.paneId})` : ""}`
							: "";
					ctx.ui.notify(
						`You are the captain for ${path.resolve(ctx.cwd)}.\n  claim: ${file}\n  label: ${label}${paneId ? `\n  pane: ${paneId}` : ""}${handover}\nIntake arrives at this session; /captain route <text> hands work to it.`,
						"info"
					);
				} catch (err) {
					ctx.ui.notify(`Captain claim failed: ${(err as Error)?.message ?? err}`, "error");
				}
				return;
			}

			if (sub === "release" || sub === "off") {
				const claim = snapshot.claim;
				if (!claim) {
					ctx.ui.notify(`No captain claimed for ${path.resolve(ctx.cwd)}.`, "info");
					return;
				}
				if (claim.sessionId !== ctx.sessionManager.getSessionId()) {
					ctx.ui.notify(
						`This project's captain is another session (${claim.sessionId.slice(0, 8)}); only it can release the claim.`,
						"warning"
					);
					return;
				}
				clearClaim(ctx.cwd);
				recordCaptainEntry(null);
				publishCaptainStatus(ctx);
				const paneId = process.env.HERDR_PANE_ID;
				if (paneId) void herdr(["pane", "rename", paneId, ""]).catch(() => {});
				ctx.ui.notify(`Released captain for ${path.resolve(ctx.cwd)}.`, "info");
				return;
			}

			if (sub === "who") {
				if (snapshot.sessions.length === 0) {
					ctx.ui.notify(`No other sessions in ${path.resolve(ctx.cwd)} (backend: ${snapshot.backend}).`, "info");
					return;
				}
				const rows = snapshot.sessions.map(
					(session) => `${session.paneId}  ${session.label ?? "(unlabelled)"}${session.state ? ` [${session.state}]` : ""}`
				);
				ctx.ui.notify(`Sessions in ${path.resolve(ctx.cwd)}:\n  ${rows.join("\n  ")}`, "info");
				return;
			}

			if (sub === "route" || sub === "hand") {
				const text = rest.join(" ").trim();
				if (!text) {
					ctx.ui.notify("Usage: /captain route <text>", "warning");
					return;
				}
				const claim = snapshot.claim;
				if (!claim) {
					ctx.ui.notify(`No captain claimed for ${path.resolve(ctx.cwd)}; nothing to route to.`, "warning");
					return;
				}
				if (snapshot.verdict?.status === "stale") {
					ctx.ui.notify(`Captain claim is stale (${snapshot.verdict.reason}); /captain claim to take over.`, "warning");
					return;
				}
				if (!claim.paneId) {
					ctx.ui.notify("Captain has no herdr pane; route through the session tools instead.", "warning");
					return;
				}
				try {
					await herdr(["agent", "prompt", claim.paneId, text], { timeout: 120_000 });
					ctx.ui.notify(`Routed to captain in ${claim.paneId}.`, "info");
				} catch (err) {
					ctx.ui.notify(`Route failed: ${(err as Error)?.message ?? err}`, "error");
				}
				return;
			}

			ctx.ui.notify(
				formatCaptainStatus({
					project: ctx.cwd,
					selfSessionId: ctx.sessionManager.getSessionId(),
					claim: snapshot.claim,
					verdict: snapshot.verdict,
					sessions: snapshot.sessions,
					backend: snapshot.backend,
				}),
				"info"
			);
		},
	});
}
