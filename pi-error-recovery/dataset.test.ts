import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareDataset, reviewPilot } from "./dataset.js";

test("private dataset preparation preserves multiplicity, removes echoed inputs, and refuses overwrite", () => {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "provider-errors-"));
	try {
		const source = join(root, "census.json");
		writeFileSync(
			source,
			JSON.stringify({
				summary: { filesScanned: 1 },
				examples: [
					{
						id: "hash-a",
						text: '400 {"error":{"message":"Invalid request","input":"PRIVATE TRANSCRIPT"}}',
						count: 3,
						providers: ["fixture"],
						sessions: ["hash-session"],
					},
				],
			})
		);
		const output = join(root, "v1");
		expect(prepareDataset(source, output)).toEqual({ items: 1, occurrences: 3 });
		expect(statSync(output).mode & 0o777).toBe(0o700);
		for (const file of readdirSync(output)) expect(statSync(join(output, file)).mode & 0o777).toBe(0o600);
		const text = readFileSync(join(output, "errors.jsonl"), "utf8");
		expect(text).not.toContain("PRIVATE TRANSCRIPT");
		expect(JSON.parse(text).label).toBeNull();
		expect(() => prepareDataset(source, output)).toThrow();
		expect(readFileSync(join(output, "errors.jsonl"), "utf8")).toBe(text);
		const labels = join(root, "review.jsonl");
		const pilot = join(root, "pilot.jsonl");
		writeFileSync(labels, JSON.stringify({ id: JSON.parse(text).id, expected: "request_shape", review: "assistant" }));
		expect(reviewPilot(join(output, "errors.jsonl"), labels, pilot)).toBe(1);
		expect(JSON.parse(readFileSync(pilot, "utf8"))).toMatchObject({
			count: 3,
			expected: "request_shape",
			training_eligible: false,
		});
		expect(() => reviewPilot(join(output, "errors.jsonl"), labels, pilot)).toThrow();
		writeFileSync(labels, JSON.stringify({ id: JSON.parse(text).id, expected: "constructor", review: "human" }));
		expect(() => reviewPilot(join(output, "errors.jsonl"), labels, join(root, "invalid.jsonl"))).toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
