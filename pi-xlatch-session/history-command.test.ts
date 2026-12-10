import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerSavedSessionCommands } from "./src/history-commands.js";

test("xlatch-resume opens the exact saved conversation using native session switching", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "xlatch-resume-")));
	try {
		const file = join(root, "saved.jsonl");
		writeFileSync(
			file,
			`${[
				{ type: "session", version: 3, id: "saved-001", cwd: root },
				{ type: "custom", customType: "xlatch-session-slot", data: { slot: "inbox", sessionId: "saved-001" } },
			]
				.map((row) => JSON.stringify(row))
				.join("\n")}\n`
		);
		const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
		const notifications: string[] = [];
		const switched: string[] = [];
		const ctx = {
			cwd: root,
			hasUI: true,
			isIdle: () => true,
			sessionManager: { getSessionId: () => "current", getLeafId: () => "leaf" },
			ui: { notify: (text: string) => notifications.push(text) },
			switchSession: async (path: string) => {
				switched.push(path);
				return { cancelled: false };
			},
		} as unknown as ExtensionCommandContext;
		registerSavedSessionCommands(
			{
				registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) =>
					commands.set(name, command.handler),
			} as unknown as ExtensionAPI,
			{ root }
		);
		await commands.get("xlatch-resume")?.("saved-001", ctx);
		expect(switched).toEqual([file]);
		expect(notifications.join("\n")).not.toContain("recover");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
