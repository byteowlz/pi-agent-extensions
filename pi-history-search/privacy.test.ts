import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRepoPrivate, setSessionPrivate } from "../pi-private/visibility.js";
import { DEFAULT_CONFIG } from "./config.js";
import historyExtension from "./index.js";
import {
	closeAll,
	findSessionPath,
	grepSession,
	listBranchesInProject,
	listRecent,
	projectDir,
	queryProject,
	readSession,
	updateProjectIndex,
} from "./indexer.js";
import { searchReport } from "./operations.js";
import { withHistoryCaller } from "./visibility-context.js";
import { HistoryWorker } from "./worker.js";
const roots: string[] = [];
const oldState = process.env.XDG_STATE_HOME;
afterEach(() => {
	closeAll();
	for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
	process.env.XDG_STATE_HOME = oldState;
});
function setup() {
	const root = mkdtempSync(join(tmpdir(), "history-privacy-"));
	roots.push(root);
	process.env.XDG_STATE_HOME = join(root, "state");
	const repo = join(root, "repo");
	const other = join(root, "other");
	const base = join(root, "sessions");
	for (const d of [join(repo, ".git"), join(other, ".git")]) mkdirSync(d, { recursive: true });
	const dir = projectDir(base, repo);
	mkdirSync(dir, { recursive: true });
	const write = (id: string, text: string) => {
		const file = join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
		writeFileSync(
			file,
			`${[
				{ type: "session", id, cwd: repo, timestamp: "2026-01-01T00:00:00Z" },
				{ type: "message", id: "entry", message: { role: "user", content: text, timestamp: 1 } },
			]
				.map((x) => JSON.stringify(x))
				.join("\n")}\n`
		);
		return file;
	};
	return {
		root,
		repo,
		other,
		base,
		dir,
		one: write("one", "Needleword private title"),
		two: write("two", "Needleword public title"),
		config: { ...DEFAULT_CONFIG, sessionsDir: base, decision: { ...DEFAULT_CONFIG.decision, enabled: false } },
	};
}
test("cached FTS, recent, branch, exact/regex and ID reads enforce the same visibility before limiting", async () => {
	const p = setup();
	await updateProjectIndex(p.dir, p.config);
	setSessionPrivate("one", true);
	await withHistoryCaller({ cwd: p.repo, sessionId: "other" }, async () => {
		expect(queryProject(p.dir, "Needleword", p.config, 1).map((x) => x.sessionId)).toEqual(["two"]);
		expect(listRecent(p.dir, 10).map((x) => x.sessionId)).toEqual(["two"]);
		expect(listBranchesInProject(p.dir, null).branches.map((x) => x.branchId)).toEqual(["two"]);
		expect(findSessionPath(p.base, "one", p.dir)).toBeNull();
		expect(() => readSession(p.one, {})).toThrow("accessible");
		expect(() => grepSession(p.one, { pattern: "Needleword" })).toThrow("accessible");
		for (const mode of ["fts", "exact", "regex"] as const) {
			const r = await searchReport({ cwd: p.repo, sessionId: "other" }, p.config, {
				scope: "all",
				query: "Needleword",
				mode,
				limit: 1,
			});
			expect(r.hits.map((x) => x.sessionId)).toEqual(["two"]);
		}
	});
	setRepoPrivate(p.repo, true);
	const hidden = await searchReport({ cwd: p.other, sessionId: "outsider" }, p.config, {
		scope: "all",
		query: "Needleword",
		project: "repo",
	});
	expect(hidden.hits).toEqual([]);
	const own = await searchReport({ cwd: p.repo, sessionId: "one" }, p.config, { scope: "current-branch", query: "Needleword" });
	expect(own.hits.map((x) => x.sessionId)).toEqual(["one"]);
});
test("optional host visibility narrows nested search and is scoped to the current job", async () => {
	const p = setup();
	const caller = { cwd: p.repo, sessionId: "other" };
	const parameters = { scope: "all", query: "Needleword", mode: "exact" } as const;
	const filtered = await withHistoryCaller(
		caller,
		() => searchReport(caller, p.config, parameters),
		(file) => file === p.two
	);
	expect(filtered.hits.map((hit) => hit.sessionId)).toEqual(["two"]);
	const denied = await withHistoryCaller(
		caller,
		() => searchReport(caller, p.config, parameters),
		() => {
			throw new Error("Synthetic host capability unavailable");
		}
	);
	expect(denied.hits).toEqual([]);
	expect((await searchReport(caller, p.config, parameters)).hits).toHaveLength(2);
});

test("registered native tools use host context, including a cold direct-ID lookup", async () => {
	const p = setup();
	writeFileSync(
		join(p.repo, "history-search.json"),
		JSON.stringify({ sessionsDir: p.base, indexOnStart: false, decision: { enabled: false } })
	);
	const tools = new Map();
	const events = new Map();
	historyExtension({
		on: (n: string, h: unknown) => events.set(n, h),
		registerTool: (t: { name: string }) => tools.set(t.name, t),
		registerCommand: () => undefined,
		registerShortcut: () => undefined,
	} as never);
	const ctx = { cwd: p.repo, mode: "rpc", sessionManager: { getSessionId: () => "other" }, getContextUsage: () => undefined };
	try {
		await events.get("session_start")({}, ctx);
		setSessionPrivate("one", true);
		for (const name of ["HistoryRead", "HistoryGrep"]) {
			const result = await tools.get(name).execute("id", { sessionId: "one", pattern: "Needleword" }, undefined, undefined, ctx);
			expect(result.structuredContent.ok).toBe(false);
			expect(JSON.stringify(result)).not.toContain("private title");
		}
		const branches = await tools.get("HistoryBranches").execute("id", { scope: "project" }, undefined, undefined, ctx);
		expect(JSON.stringify(branches)).not.toContain("private title");
		const own = { ...ctx, sessionManager: { getSessionId: () => "one" } };
		const read = await tools.get("HistoryRead").execute("id", { sessionId: "one" }, undefined, undefined, own);
		expect(JSON.stringify(read)).toContain("private title");
	} finally {
		await events.get("session_shutdown")({}, ctx);
	}
});

test("production worker carries host caller identity for search and direct reads, not query fields", async () => {
	const p = setup();
	setSessionPrivate("one", true);
	setRepoPrivate(p.repo, true);
	const w = new HistoryWorker();
	try {
		w.setCaller({ cwd: p.other, sessionId: "outsider" });
		expect(await w.call("findSessionPath", [p.base, "one", p.dir])).toBeNull();
		expect(
			(await w.call("searchReport", [{ cwd: p.other, sessionId: "outsider" }, p.config, { scope: "all", query: "Needleword" }]))
				.hits
		).toEqual([]);
		await expect(w.call("readSession", [p.one, {}])).rejects.toThrow("accessible");
		w.setCaller({ cwd: p.repo, sessionId: "one" });
		expect((await w.call("readSession", [p.one, {}])).sessionId).toBe("one");
	} finally {
		w.reset();
	}
});
