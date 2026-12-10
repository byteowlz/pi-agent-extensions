import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectCensus } from "./census.js";

test("census includes old/nested files, skips symlinks/non-errors, and separates aborts/tool failures", async () => {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "provider-census-"));
	try {
		const sessions = join(root, "sessions");
		mkdirSync(join(sessions, "nested"), { recursive: true });
		const message = (value: object) => JSON.stringify({ type: "message", message: value });
		const old = join(sessions, "old.jsonl");
		writeFileSync(
			old,
			[
				message({ role: "assistant", stopReason: "error", errorMessage: "Connection error.", provider: "fixture" }),
				message({ role: "user", content: `PRIVATE TRANSCRIPT ${"x".repeat(2_000_000)} errorMessage` }),
			].join("\n")
		);
		utimesSync(old, 1, 1);
		writeFileSync(
			join(sessions, "nested", "new.jsonl"),
			[
				message({ role: "assistant", stopReason: "error", errorMessage: "Connection error.", provider: "fixture" }),
				message({ role: "assistant", stopReason: "aborted" }),
				'{"type":"message", "message":{"role":"toolResult", "isError": true}}',
				'{"errorMessage": broken',
			].join("\n")
		);
		const outside = join(root, "outside.jsonl");
		writeFileSync(outside, message({ role: "assistant", stopReason: "error", errorMessage: "DO NOT TRAVERSE" }));
		symlinkSync(outside, join(sessions, "link.jsonl"));
		const result = await collectCensus(sessions);
		expect(result.summary).toMatchObject({
			filesDiscovered: 2,
			filesScanned: 2,
			providerErrorRecords: 2,
			sessionsWithProviderErrors: 2,
			toolFailureRecords: 1,
			abortedAssistantRecords: 1,
			issues: { symlinks: 1, malformedCandidates: 1, unreadable: 0 },
		});
		expect(result.examples).toHaveLength(1);
		expect(result.examples[0].count).toBe(2);
		for (const secret of ["PRIVATE TRANSCRIPT", root, "DO NOT TRAVERSE"]) expect(JSON.stringify(result)).not.toContain(secret);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
