import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverXlatchSessions } from "./src/history.js";

test("saved xlatch sessions survive disconnect; names, transcript mentions and inherited fork markers do not qualify", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "xlatch-history-")));
	try {
		mkdirSync(join(root, "project"));
		const save = (name: string, id: string, entries: object[], parentSession?: string) => {
			const file = join(root, "project", name);
			writeFileSync(
				file,
				`${[{ type: "session", version: 3, id, cwd: root, ...(parentSession ? { parentSession } : {}) }, ...entries]
					.map((e) => JSON.stringify(e))
					.join("\n")}\n`
			);
			return file;
		};
		const slot = (id: string, value: string | null) => ({
			type: "custom",
			customType: "xlatch-session-slot",
			data: { slot: value, sessionId: id },
		});
		const file = save("saved.jsonl", "saved-001", [
			slot("saved-001", "inbox"),
			slot("saved-001", null),
			{ type: "session_info", name: "Shared links" },
			{ type: "message", message: { role: "user", content: "PRIVATE TRANSCRIPT" } },
		]);
		save("ordinary.jsonl", "ordinary", [
			{ type: "session_info", name: "XL inbox" },
			{ type: "message", message: { role: "toolResult", details: slot("ordinary", "inbox") } },
		]);
		save("fork.jsonl", "fork-001", [slot("saved-001", "inbox")], file);
		const result = await discoverXlatchSessions(root);
		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({ id: "saved-001", file, cwd: root, name: "Shared links", lastSlot: "inbox", slot: null });
		expect(JSON.stringify(result)).not.toContain("PRIVATE TRANSCRIPT");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
