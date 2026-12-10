import { expect, test } from "bun:test";
import { registerBrowserSetup } from "./setup.ts";
const id = "a".repeat(32);
function fixture(reply, { input = id, confirm = true, browser = "Google Chrome" } = {}) {
	let handler;
	const calls = [];
	const notices = [];
	registerBrowserSetup({
		registerCommand: (_name, options) => {
			handler = options.handler;
		},
		exec: async (_cli, args) => {
			calls.push(args);
			return { stdout: JSON.stringify(reply) };
		},
	});
	const ctx = {
		hasUI: true,
		ui: {
			confirm: async () => confirm,
			input: async () => input,
			select: async () => browser,
			notify: (msg) => notices.push(msg),
		},
	};
	return { calls, notices, run: (args = "") => handler(args, ctx) };
}

test("setup status distinguishes a missing daemon, disconnected browser, and connected browser", async () => {
	const missing = fixture({ outcome: "unavailable", code: "bridge_unavailable" });
	const disconnected = fixture({ outcome: "ok", connected: false });
	const connected = fixture({ outcome: "ok", connected: true, profiles: 1 });
	for (const f of [missing, disconnected, connected]) {
		await f.run("status");
		expect(f.calls).toEqual([["status"]]);
	}
	expect(missing.notices[0]).toContain("brwsr-bridge daemon");
	expect(disconnected.notices[0]).toContain("chrome://extensions/");
	expect(connected.notices[0]).toContain("Run /browser.");
});

test("setup validates the copied ID and requires explicit registration approval", async () => {
	const bad = fixture({ outcome: "ok" }, { input: "xyz" });
	const denied = fixture({ outcome: "ok" }, { confirm: false });
	const good = fixture({ outcome: "ok" });
	for (const f of [bad, denied, good]) await f.run("register");
	expect(bad.calls).toEqual([]);
	expect(denied.calls).toEqual([]);
	expect(good.calls).toEqual([["install", id, "--browser", "chrome"]]);
	expect(good.notices[0]).toContain("Native host registered");
});
