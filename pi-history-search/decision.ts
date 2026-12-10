/**
 * Decision-model rerank of session candidates.
 *
 * Lexical recall answers "which files contain these words". A memory query
 * ("the session where I did X") needs a judgement about a whole session, so each
 * candidate becomes a card and a decision model scores it. The wire is TypeSafe
 * System One (`POST /v1/systemone`), which hosted Jev and local dcsnmkr engines
 * (`vllm-sr/d3-lite`, EG2) all speak; the question schema is shared verbatim with
 * `hstry find` so both surfaces rank with the same calibration.
 *
 * A decision ranks evidence for a human or agent. It never authorizes an action,
 * and a missing model degrades to lexical order with a warning.
 */

import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { DecisionConfig, HistorySearchConfig } from "./config.js";
import type { ExtractedMessage, HistoryHit, RoleFilter } from "./indexer.js";
import { extractMessages, roleAllowed, sessionIdFromFilename } from "./indexer.js";
import { evidenceWindow, recallTerms } from "./recall.js";
import { historyFileVisible } from "./visibility-context.js";

/** Fixed question instructions: changing them changes calibration. */
const MATCH_INSTRUCTIONS = "This conversation is the one where the user did what the query describes.";
const STRENGTH_INSTRUCTIONS = "How much of the query does this conversation actually evidence?";
const EVIDENCE_INSTRUCTIONS = "Which snippet is the strongest evidence for the match?";
const STRENGTH_LEVELS = [
	"nothing in it matches the query",
	"only a shared keyword or name",
	"a related topic, but a different task",
	"mostly the same task, some details differ",
	"exactly the described work",
];

export interface DecisionVerdict {
	/** Calibrated probability that this is the session the query describes. */
	probability: number;
	/** Expected rubric level 0..4. */
	strength?: number;
	/** Index into the card's snippets, when the model picked one. */
	evidenceIndex?: number;
	evidenceProbability?: number;
	/** Chosen snippet text, so the caller never needs the card. */
	evidence?: string;
}

export interface SessionCard {
	sessionId: string;
	project: string;
	title: string;
	updated: string;
	snippets: string[];
}

export interface DecisionReport {
	model: string | null;
	verdicts: Map<string, DecisionVerdict>;
	degraded: boolean;
	warnings: string[];
	attempts: string[];
	belowThreshold: number;
}

/** Endpoint, model, token and timeout resolved from configuration. */
export interface DecisionClient {
	endpoint: string;
	model: string;
	token: string | null;
	timeoutMs: number;
}

function resolveToken(raw: string | null): string | null {
	if (!raw) return null;
	const value = raw.trim();
	if (!value) return null;
	if (value.startsWith("env:")) {
		const name = value.slice(4).trim();
		const fromEnv = process.env[name];
		if (!fromEnv) throw new Error(`decision token environment variable ${name} is not set`);
		return fromEnv.trim();
	}
	if (value.startsWith("file:")) {
		return readFileSync(value.slice(5).trim(), "utf8").trim();
	}
	return value;
}

/** Build a client, or null when decision recall is switched off. */
export function decisionClient(config: HistorySearchConfig, overrides: Partial<DecisionConfig> = {}): DecisionClient | null {
	const settings = { ...config.decision, ...overrides };
	if (!settings.enabled) return null;
	const endpoint = (process.env.HSTRY_DECISION_ENDPOINT ?? settings.endpoint).replace(/\/+$/, "");
	if (!endpoint) throw new Error("decision.endpoint is empty");
	return {
		endpoint,
		model: settings.model.trim(),
		token: resolveToken(process.env.HSTRY_DECISION_TOKEN ?? settings.token),
		timeoutMs: Math.min(Math.max(settings.timeoutMs, 250), 60_000),
	};
}

/** Discover the served model id once per client, unless configured. */
async function modelId(client: DecisionClient): Promise<string> {
	if (client.model) return client.model;
	const response = await fetch(`${client.endpoint}/v1/models`, {
		signal: AbortSignal.timeout(client.timeoutMs),
	});
	if (!response.ok) throw new Error(`model listing failed (${response.status})`);
	const listing = (await response.json()) as { data?: { id?: unknown }[] };
	const id = listing.data?.[0]?.id;
	if (typeof id !== "string" || !id) throw new Error("decision service lists no models");
	return id;
}

/** Serialized criteria keep option order: `s0, s1, …, none`. */
function evidenceCriteria(snippets: number): Record<string, string> {
	const criteria: Record<string, string> = {};
	for (let i = 0; i < snippets; i += 1) criteria[`s${i}`] = `snippet ${i}`;
	criteria.none = "no snippet is evidence";
	return criteria;
}

export function requestBody(query: string, card: SessionCard, model: string): string {
	return JSON.stringify({
		model,
		state: {
			query,
			session: { title: card.title, project: card.project, updated: card.updated },
			snippets: card.snippets,
		},
		questions: {
			matches: { type: "noul", instructions: MATCH_INSTRUCTIONS },
			strength: {
				type: "score",
				instructions: STRENGTH_INSTRUCTIONS,
				criteria: STRENGTH_LEVELS,
			},
			evidence: {
				type: "choice",
				instructions: EVIDENCE_INSTRUCTIONS,
				criteria: evidenceCriteria(card.snippets.length),
			},
		},
	});
}

interface SystemOneAnswers {
	answers?: {
		matches?: { noul?: unknown };
		strength?: { score?: unknown };
		evidence?: { choice?: unknown; confidence?: unknown };
	};
}

const clamp01 = (value: number) => Math.min(Math.max(value, 0), 1);

export function parseVerdict(body: unknown): DecisionVerdict {
	const answers = (body as SystemOneAnswers | null)?.answers;
	const matches = answers?.matches?.noul;
	if (typeof matches !== "number") throw new Error("decision response missing the matches answer");
	const strength = answers?.strength?.score;
	const choice = answers?.evidence?.choice;
	const confidence = answers?.evidence?.confidence;
	const index = typeof choice === "string" ? choice.match(/^s(\d+)$/) : null;
	return {
		probability: clamp01(matches),
		...(typeof strength === "number" ? { strength } : {}),
		...(index ? { evidenceIndex: Number(index[1]) } : {}),
		...(typeof confidence === "number" ? { evidenceProbability: clamp01(confidence) } : {}),
	};
}

async function judge(client: DecisionClient, model: string, query: string, card: SessionCard) {
	const response = await fetch(`${client.endpoint}/v1/systemone`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(client.token ? { authorization: `Bearer ${client.token}` } : {}),
		},
		body: requestBody(query, card, model),
		signal: AbortSignal.timeout(client.timeoutMs),
	});
	if (!response.ok) throw new Error(`decision request rejected (${response.status})`);
	return parseVerdict(await response.json());
}

/** Term-dense passages from a session file: what the card shows the model. */
export function cardSnippets(file: string, query: string, filter: RoleFilter, count: number, maxChars: number): string[] {
	if (!historyFileVisible(file)) return [];
	let messages: ExtractedMessage[];
	try {
		messages = extractMessages(readFileSync(file, "utf8")).messages;
	} catch {
		return [];
	}
	const terms = recallTerms(query);
	if (!terms.length) return [];
	const scored: { score: number; index: number; snippet: string }[] = [];
	for (const [index, message] of messages.entries()) {
		if (!roleAllowed(message.role, filter === "conversation" ? "all" : filter)) continue;
		const window = evidenceWindow(message.text, 0, 4000);
		const lower = window.toLowerCase();
		let best = -1;
		for (const term of terms) {
			const at = lower.indexOf(term);
			if (at < 0) continue;
			const excerpt = evidenceWindow(window, at, maxChars).replace(/\s+/g, " ").trim();
			const coverage = terms.filter((t) => excerpt.toLowerCase().includes(t)).length;
			if (coverage > best) {
				best = coverage;
				scored.push({ score: coverage, index, snippet: excerpt });
			}
		}
	}
	const ranked = scored.sort((a, b) => b.score - a.score || a.index - b.index);
	const unique: string[] = [];
	for (const { snippet } of ranked) {
		if (snippet && !unique.includes(snippet)) unique.push(snippet);
		if (unique.length >= count) break;
	}
	return unique;
}

/** Order judged sessions by probability, then rubric strength, then lexical order. */
export function rankHits<T extends HistoryHit>(hits: T[], verdicts: Map<string, DecisionVerdict>): T[] {
	return [...hits].sort((a, b) => {
		const pa = verdicts.get(a.sessionId)?.probability ?? 0;
		const pb = verdicts.get(b.sessionId)?.probability ?? 0;
		if (pb !== pa) return pb - pa;
		const sa = verdicts.get(a.sessionId)?.strength ?? 0;
		const sb = verdicts.get(b.sessionId)?.strength ?? 0;
		if (sb !== sa) return sb - sa;
		return 0;
	});
}

/**
 * Rerank hits with the decision model.
 *
 * `files` maps session ids to their files so a card can carry several evidence
 * snippets instead of the single lexical one. Failures are reported, never
 * silent: the caller keeps lexical order and shows the warning.
 */
export async function rerankSessions(
	hits: HistoryHit[],
	query: string,
	files: Map<string, string>,
	config: HistorySearchConfig,
	overrides: Partial<DecisionConfig> = {}
): Promise<DecisionReport> {
	const report: DecisionReport = {
		model: null,
		verdicts: new Map(),
		degraded: false,
		warnings: [],
		attempts: [],
		belowThreshold: 0,
	};
	if (!hits.length || !query.trim()) return report;
	let client: DecisionClient | null;
	try {
		client = decisionClient(config, overrides);
	} catch (error) {
		report.degraded = true;
		report.warnings.push(
			`decision recall misconfigured (${error instanceof Error ? error.message : "unknown"}); lexical order kept`
		);
		return report;
	}
	if (!client) {
		report.warnings.push("decision recall disabled; lexical ranking only");
		return report;
	}
	const settings = { ...config.decision, ...overrides };
	const wanted = Math.min(Math.max(settings.candidates, 1), 32);
	const candidates = hits
		.flatMap((hit) => {
			const file = files.get(hit.sessionId);
			return file && historyFileVisible(file) ? [{ hit, file }] : [];
		})
		.slice(0, wanted);
	if (!candidates.length) return report;

	// Build cards just before dispatch. A disappeared/newly hidden file must
	// never fall back to a cached title or snippet.
	function* visibleCards(): Generator<SessionCard> {
		for (const { hit, file } of candidates) {
			if (!historyFileVisible(file)) continue;
			const snippets = cardSnippets(
				file,
				query,
				"conversation",
				Math.min(Math.max(settings.snippets, 1), 6),
				Math.min(Math.max(settings.snippetChars, 80), 1000)
			);
			if (!historyFileVisible(file)) continue;
			yield {
				sessionId: hit.sessionId,
				project: hit.project,
				title: hit.sessionName ?? hit.title ?? "(untitled)",
				updated: hit.timestamp.slice(0, 10),
				snippets: snippets.length ? snippets.slice(0, Math.max(settings.snippets, 1)) : hit.matches.map((m) => m.snippet),
			};
		}
	}
	let model: string;
	try {
		model = await modelId(client);
	} catch (error) {
		report.degraded = true;
		report.warnings.push(
			`decision model unavailable (${error instanceof Error ? error.message : "unknown"}); lexical order kept`
		);
		return report;
	}
	const cards = visibleCards();
	const first = cards.next();
	if (first.done) return report;
	report.model = model;
	report.attempts.push(`decision:${model}`);
	// Probe one card: a connection, auth or contract failure fails them all, so
	// spend one timeout rather than one per candidate.
	try {
		const verdict = await judge(client, model, query, first.value);
		report.verdicts.set(first.value.sessionId, withEvidence(verdict, first.value));
	} catch (error) {
		report.degraded = true;
		report.warnings.push(
			`decision model unavailable (${error instanceof Error ? error.message : "unknown"}); lexical order kept`
		);
		return report;
	}
	const rest = [...cards];
	const results = await Promise.allSettled(rest.map((card) => judge(client as DecisionClient, model, query, card)));
	for (const [index, result] of results.entries()) {
		if (result.status === "fulfilled") {
			report.verdicts.set(rest[index].sessionId, withEvidence(result.value, rest[index]));
		} else {
			const reason = result.reason instanceof Error ? result.reason.message : "unknown";
			report.warnings.push(`decision failed for ${rest[index].sessionId}: ${reason}`);
		}
	}
	if (report.verdicts.size === 0) {
		report.degraded = true;
		return report;
	}
	const minProbability = Math.min(Math.max(settings.minProbability, 0), 1);
	report.belowThreshold = [...report.verdicts.values()].filter((v) => v.probability < minProbability).length;
	if (report.belowThreshold === report.verdicts.size) {
		report.warnings.push(`no session reached the match threshold (${minProbability}); candidates are shown below it`);
	}
	return report;
}

function withEvidence(verdict: DecisionVerdict, card: SessionCard): DecisionVerdict {
	if (verdict.evidenceIndex === undefined) return verdict;
	const evidence = card.snippets[verdict.evidenceIndex];
	return evidence ? { ...verdict, evidence } : verdict;
}

/** Sessions that stay in the reported list: above threshold, or judged at all. */
export function keepByThreshold<T extends HistoryHit>(hits: T[], report: DecisionReport, minProbability: number): T[] {
	if (report.verdicts.size === 0) return hits;
	const kept = hits.filter((hit) => {
		const verdict = report.verdicts.get(hit.sessionId);
		return !verdict || verdict.probability >= minProbability;
	});
	// A report must never read as "this session does not exist": keep the best
	// candidate when everything fell below the threshold.
	return kept.length ? kept : hits.slice(0, 1);
}

/** Session id → file, for the candidate sessions in one search. */
export function sessionFiles(dirs: string[], ids: Set<string>, list: (dir: string) => string[]): Map<string, string> {
	const files = new Map<string, string>();
	for (const dir of dirs) {
		for (const name of list(dir)) {
			const id = sessionIdFromFilename(basename(join(dir, name)));
			if (ids.has(id) && !files.has(id)) files.set(id, join(dir, name));
		}
	}
	return files;
}
