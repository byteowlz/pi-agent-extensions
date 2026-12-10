/** Private-corpus preparation and explicit EAVS evaluation; never called by the live extension. */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { collectCensus } from "./census.js";
import { type CensusExample, ERROR_CLASSES, type ErrorClass, classifierRequest, prepareCorpus } from "./corpus.js";

export function privateFile(path: string, text: string): void {
	const fd = openSync(path, "wx", 0o600);
	try {
		writeFileSync(fd, text);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}
export function prepareDataset(censusFile: string, output: string): { items: number; occurrences: number } {
	const census = JSON.parse(readFileSync(censusFile, "utf8")) as { summary: unknown; examples: CensusExample[] };
	const rows = prepareCorpus(census.examples);
	mkdirSync(output, { mode: 0o700 }); // immutable version: existing destination is an error
	privateFile(join(output, "errors.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
	privateFile(join(output, "census.json"), `${JSON.stringify(census.summary, null, 2)}\n`);
	privateFile(
		join(output, "provenance.json"),
		`${JSON.stringify(
			{
				schema: 1,
				private: true,
				training_eligible: false,
				labels: "unlabeled",
				teacher_training: "No Jev outputs permitted: TypeSafe MCA section 2.3(b)",
				source:
					"All regular normal-store Pi JSONL files at census time; symlinks and age vaults excluded. Only assistant provider errors retained.",
				redaction: "Best effort only; restricted, not anonymous. Validation-echoed request bodies omitted.",
				splits:
					"Unassigned. Group by source session AND error template before training; shared-template/session components may be large.",
				items: rows.length,
				occurrences: rows.reduce((sum, row) => sum + row.count, 0),
			},
			null,
			2
		)}\n`
	);
	return { items: rows.length, occurrences: rows.reduce((sum, row) => sum + row.count, 0) };
}

export function reviewPilot(errors: string, labels: string, output: string): number {
	const source = readFileSync(errors, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as CensusExample);
	const lookup = new Map(source.map((row) => [row.id, row]));
	const seen = new Set<string>();
	const rows = readFileSync(labels, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const label = JSON.parse(line) as { id: string; expected: ErrorClass; review: string };
			const row = lookup.get(label.id);
			if (
				!row ||
				seen.has(label.id) ||
				!Object.hasOwn(ERROR_CLASSES, label.expected) ||
				!["assistant", "human"].includes(label.review)
			)
				throw new Error("Unknown, duplicate or invalid review label");
			seen.add(label.id);
			return {
				id: row.id,
				text: row.text,
				count: row.count,
				expected: label.expected,
				review: label.review,
				training_eligible: false,
			};
		});
	if (!rows.length) throw new Error("Review set is empty");
	privateFile(output, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
	return rows.length;
}

export interface PilotRow {
	id: string;
	text: string;
	expected: ErrorClass;
	count: number;
}
interface Answer {
	type?: string;
	choice?: string;
	confidence?: number;
	probabilities?: Record<string, number>;
}
export async function evaluatePilot(input: string, output: string, providerName = "eavs-d3"): Promise<object> {
	const config = (() => {
		try {
			return JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "models.json"), "utf8"));
		} catch {
			throw new Error("Cannot read provider configuration");
		}
	})();
	const provider = config.providers?.[providerName];
	if (!provider || provider.api !== "typesafe-system-one")
		throw new Error("An explicitly configured System One provider is required");
	const model = provider.models?.[0]?.id;
	const key = provider.apiKey;
	if (typeof model !== "string" || typeof key !== "string" || !key || key.startsWith("!"))
		throw new Error("Configured model/key is unavailable");
	const token = key.startsWith("env:") ? process.env[key.slice(4)] : key;
	if (!token) throw new Error("Configured credential environment variable is unavailable");
	const rows = readFileSync(input, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as PilotRow);
	if (!rows.length || new Set(rows.map((row) => row.id)).size !== rows.length)
		throw new Error("Pilot must contain unique nonempty cases");
	for (const row of rows) if (!Object.hasOwn(ERROR_CLASSES, row.expected)) throw new Error("Invalid pilot label");
	mkdirSync(output, { mode: 0o700 });
	const results: {
		id: string;
		expected: ErrorClass;
		actual?: string;
		probability?: number;
		confidence?: number;
		ms: number;
		error?: string;
	}[] = [];
	// Bounded fan-out, single request per row; never retry an uncertain or rate-limited teacher call.
	let cursor = 0;
	await Promise.all(
		Array.from({ length: Math.min(4, rows.length) }, async () => {
			while (cursor < rows.length) {
				const row = rows[cursor++];
				const start = Date.now();
				try {
					const response = await fetch(`${provider.baseUrl.replace(/\/+$/, "")}/systemone`, {
						method: "POST",
						headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
						body: JSON.stringify(classifierRequest(row.text, model)),
						signal: AbortSignal.timeout(20_000),
					});
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					const payload = (await response.json()) as { answers?: { kind?: Answer } };
					const answer = payload.answers?.kind;
					if (answer?.type !== "choice" || !answer.choice || !Object.hasOwn(ERROR_CLASSES, answer.choice))
						throw new Error("Invalid classifier response");
					results.push({
						id: row.id,
						expected: row.expected,
						actual: answer.choice,
						probability: answer.probabilities?.[answer.choice],
						confidence: answer.confidence,
						ms: Date.now() - start,
					});
				} catch (error) {
					results.push({
						id: row.id,
						expected: row.expected,
						ms: Date.now() - start,
						error:
							error instanceof Error && /^HTTP \d{3}$|^Invalid classifier response$/.test(error.message)
								? error.message
								: "Teacher request failed",
					});
				}
			}
		})
	);
	const ordered = rows.map((row) => results.find((result) => result.id === row.id));
	const correct = results.filter((row) => row.actual === row.expected).length;
	const accepted = results.filter((row) => row.actual && (row.probability ?? 0) >= 0.9);
	const ms = results.map((row) => row.ms).sort((a, b) => a - b);
	const report = {
		schema: 1,
		model,
		provider: providerName,
		cases: rows.length,
		correct,
		accuracy: correct / rows.length,
		errors: results.filter((row) => row.error).length,
		probabilityThreshold: 0.9,
		accepted: accepted.length,
		acceptedCorrect: accepted.filter((row) => row.actual === row.expected).length,
		medianMs: ms[Math.floor(ms.length / 2)],
		note: "Assistant-reviewed pilot labels, not human gold, calibration or held-out training proof. Confidence and winning probability are reported separately.",
		mismatches: results.filter((row) => row.actual !== row.expected),
		results: ordered,
	};
	privateFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
	return { ...report, results: undefined };
}

if (import.meta.main) {
	const [command, input, output, extra] = process.argv.slice(2);
	try {
		if (!input || !output)
			throw new Error(
				"Usage: dataset.ts census <sessions-root> <new-private-census.json> | prepare <private-census.json> <new-output-dir> | evaluate <pilot.jsonl> <new-output-dir> [provider]"
			);
		if (command === "review" && !extra)
			throw new Error(
				"Usage: dataset.ts review <errors.jsonl> <new-pilot.jsonl> <review-labels.jsonl>; labels require id, expected, review=human|assistant"
			);
		const census = command === "census" ? await collectCensus(input) : undefined;
		if (census) privateFile(output, `${JSON.stringify(census)}\n`);
		const result = census
			? census.summary
			: command === "review"
				? { cases: reviewPilot(input, extra ?? "", output), training_eligible: false }
				: command === "prepare"
					? prepareDataset(input, output)
					: command === "evaluate"
						? await evaluatePilot(input, output, extra)
						: (() => {
								throw new Error("Unknown command");
							})();
		console.log(JSON.stringify(result));
	} catch (error) {
		console.error(error instanceof SyntaxError ? "Invalid JSON input (private details withheld)" : (error as Error).message);
		process.exitCode = 1;
	}
}
