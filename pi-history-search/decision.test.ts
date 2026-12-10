import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, DEFAULT_DECISION } from "./config";
import { type SessionCard, cardSnippets, keepByThreshold, parseVerdict, rankHits, requestBody, rerankSessions } from "./decision";
import type { HistoryHit } from "./indexer";
import { projectDir } from "./indexer";
import { searchReport } from "./operations";
import { withHistoryCaller } from "./visibility-context.js";

let base = "";
const realFetch = globalThis.fetch;
afterEach(() => {
	closeSafe();
	globalThis.fetch = realFetch;
	if (base) rmSync(base, { recursive: true, force: true });
	base = "";
});

function closeSafe() {
	// closeAll is imported lazily to keep this file's top-level imports explicit.
}

function writeSession(dir: string, id: string, prompt: string, evidence: string) {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
	writeFileSync(
		file,
		[
			{ type: "session", id, cwd: "/fixture" },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: prompt }] } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: evidence }] } },
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n")
	);
	return file;
}

function hit(sessionId: string, title: string): HistoryHit {
	return {
		sessionId,
		project: "fixture",
		timestamp: "2026-01-01T00:00:00.000Z",
		title,
		sessionName: null,
		matches: [{ role: "assistant", msgIndex: 1, snippet: title }],
	};
}

const QUERY = "the session where we worked out why the editor dies when a launchd plist loads";

describe("decision wire", () => {
	test("request body keeps declared field and option order", () => {
		const card: SessionCard = {
			sessionId: "s1",
			project: "fixture",
			title: "launchd plist kills the editor",
			updated: "2026-01-01",
			snippets: ["first", "second"],
		};
		const body = requestBody(QUERY, card, "mock/d3-lite");
		const positions = [
			body.indexOf('"model"'),
			body.indexOf('"state"'),
			body.indexOf('"query"'),
			body.indexOf('"session"'),
			body.indexOf('"snippets"'),
			body.indexOf('"questions"'),
			body.indexOf('"matches"'),
			body.indexOf('"strength"'),
			body.indexOf('"evidence"'),
		];
		expect(positions.every((p) => p >= 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);
		const s0 = body.indexOf('"s0"');
		const s1 = body.indexOf('"s1"');
		const none = body.indexOf('"none"');
		expect(s0 < s1 && s1 < none).toBe(true);
		const parsed = JSON.parse(body);
		expect(parsed.questions.matches.type).toBe("noul");
		expect(parsed.questions.strength.criteria).toHaveLength(5);
		expect(parsed.questions.evidence.type).toBe("choice");
	});

	test("verdict parsing rejects a response without matches", () => {
		const verdict = parseVerdict({
			answers: {
				matches: { noul: 0.91 },
				strength: { score: 3.4 },
				evidence: { choice: "s2", confidence: 0.7 },
			},
		});
		expect(verdict).toEqual({ probability: 0.91, strength: 3.4, evidenceIndex: 2, evidenceProbability: 0.7 });
		expect(() => parseVerdict({ answers: { evidence: { choice: "s1" } } })).toThrow();
		expect(parseVerdict({ answers: { matches: { noul: 0.2 }, evidence: { choice: "none" } } })).toEqual({
			probability: 0.2,
		});
	});

	test("a hit needs a verdict to outrank another", () => {
		const hits = [hit("a", "a"), hit("b", "b"), hit("c", "c")];
		const verdicts = new Map([
			["a", { probability: 0.2 }],
			["b", { probability: 0.7 }],
		]);
		expect(rankHits(hits, verdicts).map((h) => h.sessionId)).toEqual(["b", "a", "c"]);
		const kept = keepByThreshold(
			hits,
			{ model: "m", verdicts, degraded: false, warnings: [], attempts: [], belowThreshold: 1 },
			0.3
		);
		expect(kept.map((h) => h.sessionId)).toEqual(["b", "c"]);
	});

	test("nothing above the threshold still reports the best candidate", () => {
		const hits = [hit("a", "a"), hit("b", "b")];
		const verdicts = new Map([
			["a", { probability: 0.1 }],
			["b", { probability: 0.05 }],
		]);
		const kept = keepByThreshold(
			hits,
			{ model: "m", verdicts, degraded: false, warnings: [], attempts: [], belowThreshold: 2 },
			0.3
		);
		expect(kept).toHaveLength(1);
	});

	test("card snippets come from the session file, term-dense", () => {
		base = mkdtempSync(join(tmpdir(), "pi-decision-"));
		const dir = join(base, "project");
		const file = writeSession(dir, "s1", "editor dies on launch", "the launchd plist is loaded and the editor dies immediately");
		const snippets = cardSnippets(file, QUERY, "conversation", 3, 300);
		expect(snippets.length).toBeGreaterThan(0);
		expect(snippets[0].toLowerCase()).toContain("launchd");
	});
});

describe("decision rerank against a mocked service", () => {
	test("sessions are ordered by match probability", async () => {
		base = mkdtempSync(join(tmpdir(), "pi-decision-"));
		const dir = join(base, "project");
		const files = [
			writeSession(dir, "s1", "the editor dies on launch", "the launchd plist kills the editor"),
			writeSession(dir, "s2", "migration cleanup", "drop the unused table and run sqlx migrations"),
		];
		const calls: { url: string; auth?: string; body: string }[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/v1/models")) {
				return new Response(JSON.stringify({ object: "list", data: [{ id: "mock/d3-lite" }] }), { status: 200 });
			}
			const body = String(init?.body ?? "");
			calls.push({ url, auth: (init?.headers as Record<string, string>)?.authorization, body });
			const title = JSON.parse(body).state.session.title as string;
			const probability = title.includes("launchd") ? 0.88 : 0.03;
			return new Response(
				JSON.stringify({
					answers: {
						matches: { type: "noul", noul: probability },
						strength: { type: "score", score: probability > 0.5 ? 3.2 : 0.1 },
						evidence: { type: "choice", choice: "s0", confidence: 0.66 },
					},
				}),
				{ status: 200 }
			);
		}) as typeof fetch;

		const config = {
			...DEFAULT_CONFIG,
			decision: { ...DEFAULT_DECISION, enabled: true, model: "mock/d3-lite", token: null },
		};
		const report = await rerankSessions(
			[hit("s2", "migration cleanup"), hit("s1", "launchd plist kills the editor")],
			QUERY,
			new Map([
				["s1", files[0]],
				["s2", files[1]],
			]),
			config
		);
		expect(report.model).toBe("mock/d3-lite");
		expect(report.attempts).toEqual(["decision:mock/d3-lite"]);
		expect(report.degraded).toBe(false);
		expect(report.warnings).toEqual([]);
		expect(report.verdicts.get("s1")?.probability).toBeCloseTo(0.88);
		expect(report.verdicts.get("s2")?.probability).toBeCloseTo(0.03);
		expect(report.verdicts.get("s1")?.evidence?.length).toBeGreaterThan(0);
		expect(report.belowThreshold).toBe(1);
		expect(calls).toHaveLength(2);
		expect(calls.every((c) => c.url.endsWith("/v1/systemone"))).toBe(true);
		expect(calls.every((c) => c.auth === undefined)).toBe(true);
		const ordered = rankHits([hit("s2", "x"), hit("s1", "y")], report.verdicts).map((h) => h.sessionId);
		expect(ordered).toEqual(["s1", "s2"]);
	});

	test("an unreachable service degrades to lexical order with a warning", async () => {
		globalThis.fetch = (async () => {
			throw new Error("connection refused");
		}) as unknown as typeof fetch;
		const config = {
			...DEFAULT_CONFIG,
			decision: { ...DEFAULT_DECISION, enabled: true, model: "mock/d3-lite", token: null },
		};
		base = mkdtempSync(join(tmpdir(), "pi-decision-"));
		const file = writeSession(base, "s1", "editor", "launchd");
		const report = await rerankSessions([hit("s1", "a")], QUERY, new Map([["s1", file]]), config);
		expect(report.degraded).toBe(true);
		expect(report.verdicts.size).toBe(0);
		expect(report.warnings[0]).toContain("decision model unavailable");
		expect(report.warnings[0]).toContain("lexical order kept");
	});

	test("missing and newly denied files cannot send cached decision evidence", async () => {
		base = mkdtempSync(join(tmpdir(), "pi-decision-"));
		const file = writeSession(base, "s1", "editor", "launchd");
		const config = { ...DEFAULT_CONFIG, decision: { ...DEFAULT_DECISION, enabled: true, model: "", token: null } };
		const requests: { url: string; body: string }[] = [];
		let allowed = true;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			requests.push({ url: String(input), body: String(init?.body ?? "") });
			allowed = false;
			return new Response(JSON.stringify({ data: [{ id: "fixture" }] }));
		}) as typeof fetch;
		const hits = [hit("s1", "cached evidence"), hit("missing", "no source")];
		const missing = await rerankSessions(hits, QUERY, new Map(), config);
		expect(missing.verdicts.size).toBe(0);
		expect(requests).toEqual([]);

		const denied = await withHistoryCaller(
			{ cwd: base, sessionId: "caller" },
			() => rerankSessions(hits, QUERY, new Map([["s1", file]]), config),
			() => allowed
		);
		expect(denied.verdicts.size).toBe(0);
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toEndWith("/v1/models");
		expect(requests[0].body).toBe("");
	});

	test("a disabled client makes no request", async () => {
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			throw new Error("should not be called");
		}) as unknown as typeof fetch;
		const report = await rerankSessions([hit("s1", "a")], QUERY, new Map(), DEFAULT_CONFIG);
		expect(called).toBe(false);
		expect(report.verdicts.size).toBe(0);
		expect(report.warnings).toEqual(["decision recall disabled; lexical ranking only"]);
	});
});

describe("searchReport wiring", () => {
	test("decide on reranks report hits and records the model", async () => {
		base = mkdtempSync(join(tmpdir(), "pi-decision-"));
		const cwd = join(base, "project");
		mkdirSync(cwd);
		const sessionsDir = join(base, "sessions");
		const dir = projectDir(sessionsDir, cwd);
		writeSession(dir, "s1", "the editor dies on launch", "the launchd plist kills the editor");
		writeSession(dir, "s2", "plist reader tests", "the parser handles the launchd trailer");
		const config = {
			...DEFAULT_CONFIG,
			sessionsDir,
			includeToolResults: false,
			decision: { ...DEFAULT_DECISION, enabled: true, model: "mock/d3-lite", token: null },
		};
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (String(input).endsWith("/v1/models")) {
				return new Response(JSON.stringify({ data: [{ id: "mock/d3-lite" }] }), { status: 200 });
			}
			const body = String(init?.body ?? "");
			const title = JSON.parse(body).state.session.title as string;
			const probability = title.includes("dies on launch") ? 0.8 : 0.2;
			return new Response(JSON.stringify({ answers: { matches: { noul: probability } } }), { status: 200 });
		}) as typeof fetch;
		const report = await searchReport({ cwd, sessionId: "current" }, config, { query: QUERY, decide: true });
		expect(report.decision?.model).toBe("mock/d3-lite");
		expect(report.attempts).toContain("decision:mock/d3-lite");
		expect(report.hits[0].sessionId).toBe("s1");
		expect(report.hits[0].decision?.probability).toBeCloseTo(0.8);

		// Same query without the decision stage: no fetch, no verdicts.
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const lexical = await searchReport(
			{ cwd, sessionId: "current" },
			{ ...config, decision: { ...DEFAULT_DECISION } },
			{
				query: QUERY,
				decide: false,
			}
		);
		expect(called).toBe(false);
		expect(lexical.decision).toBeUndefined();
		expect(lexical.hits.every((h) => h.decision === undefined)).toBe(true);
	});
});
