import { basename } from "node:path";
import { type HistorySearchConfig, resolveSessionsBase } from "./config.js";
import { keepByThreshold, rankHits, rerankSessions, sessionFiles } from "./decision.js";
import {
	branchScopeSessionIds,
	listBranchesInProject,
	listProjectDirs,
	listSessionFiles,
	prettyProject,
	projectDir,
} from "./indexer.js";
import { type RecallParams, type RecallReport, searchRecall } from "./recall.js";
import { withHistoryCaller } from "./visibility-context.js";

export interface SearchContext {
	cwd: string;
	sessionId: string | null;
}
/** Runs only in the history process in production. No Pi context crosses IPC. */
export async function searchReport(ctx: SearchContext, config: HistorySearchConfig, params: RecallParams): Promise<RecallReport> {
	return withHistoryCaller(ctx, () => searchForCaller(ctx, config, params));
}
async function searchForCaller(ctx: SearchContext, config: HistorySearchConfig, params: RecallParams): Promise<RecallReport> {
	const base = resolveSessionsBase(config);
	const currentDir = projectDir(base, ctx.cwd);
	const scope = params.scope ?? "project";
	const currentId = ctx.sessionId;
	const exclude = config.excludeCurrentSession && scope !== "current-branch" ? currentId : null;
	let allowed: Set<string> | undefined;
	if (scope !== "all" && scope !== "project") {
		const listing = listBranchesInProject(currentDir, currentId, config.branchAliases);
		allowed = branchScopeSessionIds(
			listing.branches,
			listing.currentBranchId,
			scope as "current-tree" | "current-branch" | "siblings" | "ancestors" | "descendants"
		);
	}
	const dirs =
		scope === "all"
			? listProjectDirs(base).filter(
					(dir) => !params.project || prettyProject(basename(dir)).toLowerCase().includes(params.project.toLowerCase())
				)
			: [currentDir];
	const report = await searchRecall(
		dirs.map((dir) => ({ dir, current: dir === currentDir, allowed })),
		config,
		params,
		exclude
	);
	if (params.verbose) {
		for (const dir of dirs) {
			const branches = listBranchesInProject(dir, currentId, config.branchAliases).branches;
			for (const hit of report.hits) hit.branch ??= branches.find((b) => b.branchId === hit.sessionId);
		}
	}
	const decide = params.decide ?? config.decision.enabled;
	if (decide && report.hits.length && params.query?.trim()) {
		const files = sessionFiles(dirs, new Set(report.hits.map((hit) => hit.sessionId)), listSessionFiles);
		const decision = await rerankSessions(report.hits, params.query, files, config);
		if (decision.model) {
			report.attempts.push(...decision.attempts);
			report.decision = {
				model: decision.model,
				degraded: decision.degraded,
				belowThreshold: decision.belowThreshold,
			};
		}
		report.warnings.push(...decision.warnings);
		if (decision.verdicts.size) {
			for (const hit of report.hits) hit.decision = decision.verdicts.get(hit.sessionId);
			const ranked = rankHits(report.hits, decision.verdicts);
			const kept = keepByThreshold(ranked, decision, config.decision.minProbability);
			const limit = params.limit ?? config.maxResults;
			report.truncated = report.truncated || kept.length > limit;
			report.hits = kept.slice(0, limit);
		}
	}
	report.warnings = [...new Set(report.warnings)];
	return report;
}
