/** Read-only error-field census. All normal-store JSONL files; no recency or size cutoff. */
import { constants, createReadStream, lstatSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { type CensusExample, digest, sanitizeError } from "./corpus.js";

interface Issues {
	symlinks: number;
	unreadable: number;
	malformedCandidates: number;
	filesChangedDuringRead: number;
}
interface Counts {
	filesScanned: number;
	bytesScanned: number;
	providerErrorRecords: number;
	sessionsWithProviderErrors: number;
	toolFailureRecords: number;
	abortedAssistantRecords: number;
}
type RecordFact = { kind: "tool" | "aborted" | "malformed" } | { kind: "error"; error: string; provider: string };

function sessionFiles(root: string, issues: Issues): string[] {
	const files: string[] = [];
	const stack = [root];
	while (stack.length) {
		const dir = stack.pop();
		if (!dir) break;
		try {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const path = join(dir, entry.name);
				if (entry.isSymbolicLink()) issues.symlinks++;
				else if (entry.isDirectory()) stack.push(path);
				else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
			}
		} catch {
			issues.unreadable++;
		}
	}
	return files.sort();
}
function recordFact(line: string): RecordFact | undefined {
	if (!line.includes("errorMessage") && !/"isError"\s*:\s*true/.test(line) && !/"stopReason"\s*:\s*"aborted"/.test(line)) return;
	let entry: { type?: unknown; message?: Record<string, unknown> } | null;
	try {
		entry = JSON.parse(line);
	} catch {
		return { kind: "malformed" };
	}
	const message = entry?.message;
	if (entry?.type !== "message" || !message) return;
	if (message.role === "toolResult" && message.isError === true) return { kind: "tool" };
	if (message.role !== "assistant") return;
	if (message.stopReason === "aborted") return { kind: "aborted" };
	if (message.stopReason !== "error" || typeof message.errorMessage !== "string" || !message.errorMessage) return;
	return { kind: "error", error: message.errorMessage, provider: String(message.provider ?? "unknown") };
}
function addExample(examples: Map<string, CensusExample>, error: string, provider: string, session: string): void {
	const text = sanitizeError(error);
	const id = digest(text);
	const row = examples.get(id) ?? { id, text, count: 0, providers: [], sessions: [], truncated: false };
	row.count++;
	row.providers = [...new Set([...row.providers, provider])];
	row.sessions = [...new Set([...row.sessions, session])];
	row.truncated ||= error.length > 2048;
	examples.set(id, row);
}
async function scanFile(
	file: string,
	session: string,
	examples: Map<string, CensusExample>,
	counts: Counts,
	issues: Issues
): Promise<void> {
	const before = lstatSync(file);
	if (!before.isFile() || before.isSymbolicLink()) {
		issues.symlinks++;
		return;
	}
	const stream = createReadStream(file, { flags: constants.O_RDONLY | constants.O_NOFOLLOW });
	let found = false;
	let failure: Error | undefined;
	const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
	const failed = (error: Error): void => {
		failure = error;
		lines.close();
	};
	stream.on("error", failed);
	lines.on("error", failed);
	for await (const line of lines) {
		const fact = recordFact(line);
		if (!fact) continue;
		switch (fact.kind) {
			case "malformed":
				issues.malformedCandidates++;
				break;
			case "tool":
				counts.toolFailureRecords++;
				break;
			case "aborted":
				counts.abortedAssistantRecords++;
				break;
			case "error":
				counts.providerErrorRecords++;
				found = true;
				addExample(examples, fact.error, fact.provider, session);
		}
	}
	if (failure) throw failure;
	const after = lstatSync(file);
	if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) issues.filesChangedDuringRead++;
	counts.bytesScanned += before.size;
	counts.filesScanned++;
	if (found) counts.sessionsWithProviderErrors++;
}

export async function collectCensus(sourceRoot: string): Promise<{ summary: object; examples: CensusExample[] }> {
	const root = resolve(sourceRoot);
	if (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) throw new Error("Census root must be a real directory");
	const issues: Issues = { symlinks: 0, unreadable: 0, malformedCandidates: 0, filesChangedDuringRead: 0 };
	const counts: Counts = {
		filesScanned: 0,
		bytesScanned: 0,
		providerErrorRecords: 0,
		sessionsWithProviderErrors: 0,
		toolFailureRecords: 0,
		abortedAssistantRecords: 0,
	};
	const examples = new Map<string, CensusExample>();
	const files = sessionFiles(root, issues);
	for (const file of files) {
		try {
			await scanFile(file, digest(relative(root, file)), examples, counts, issues);
		} catch {
			issues.unreadable++;
		}
	}
	return {
		summary: {
			scope: "all regular normal-store Pi JSONL files; no age vaults or symlink traversal; no date/size cutoff",
			filesDiscovered: files.length,
			...counts,
			uniqueSanitizedErrors: examples.size,
			issues,
		},
		examples: [...examples.values()],
	};
}
