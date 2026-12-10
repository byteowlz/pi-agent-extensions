import { expect, test } from "bun:test";
import { browserTools, toolRoute } from "./browser-tool.ts";
import brwsr from "./index.ts";
const nativeId = "synthetic-remote-pi";
test("Pi command pins the invoking session and chosen destination", async () => {
	let handler;
	let session = nativeId;
	const calls = [];
	brwsr({
		on() {},
		registerCommand(name, command) {
			if (name === "browser") handler = command.handler;
		},
		async exec(command, args) {
			calls.push([command, ...args]);
			return { code: 0, stdout: JSON.stringify({ outcome: "ok", value: ["local", "laptop"], ssh: null }) };
		},
	});
	const ctx = { hasUI: true, sessionManager: { getSessionId: () => session }, ui: { select: async () => "laptop", notify() {} } };
	await handler("", ctx);
	expect(calls[2].slice(1)).toEqual([
		"chat-open",
		"--session",
		nativeId,
		"--destination",
		"laptop",
		"--pid",
		String(process.pid),
		"--expected-ssh",
		"",
	]);
	ctx.ui.select = async () => {
		session = "different";
		return "laptop";
	};
	await handler("", ctx);
	expect(calls).toHaveLength(4);
});

test("only a successful launch registers and advertises a tool, and explicit disable removes it", async () => {
	const commands = new Map();
	const tools = new Map();
	const events = new Map();
	let active = ["read"];
	let outcome = "unavailable";
	brwsr({
		registerCommand: (name, command) => commands.set(name, command.handler),
		on: (name, handler) => events.set(name, handler),
		registerTool: (tool) => tools.set(tool.name, tool),
		getActiveTools: () => active,
		setActiveTools: (names) => {
			active = names;
		},
		async exec(_, args) {
			if (args[0] === "chat-route") return { code: 0, stdout: '{"outcome":"ok","ssh":null}' };
			return { code: 0, stdout: JSON.stringify({ outcome, tool_route: { profile: "p_demo", ssh: "laptop" } }) };
		},
	});
	const ctx = { hasUI: true, sessionManager: { getSessionId: () => nativeId }, ui: { notify() {} } };
	await commands.get("browser")("laptop", ctx);
	expect(tools.size).toBe(0);
	outcome = "ok";
	await commands.get("browser")("laptop", ctx);
	expect(active).toEqual(["read", "brwsr_bridge"]);
	expect(tools.get("brwsr_bridge").promptSnippet).toContain("shared tabs");
	await commands.get("browser-tools-off")("", ctx);
	expect(active).toEqual(["read"]);
	await commands.get("browser")("laptop", ctx);
	await events.get("session_start")();
	expect(active).toEqual(["read"]);
});

test("native tool is fenced to the exact Pi session and pinned SSH and profile", async () => {
	let tool;
	let active = [];
	const calls = [];
	const bind = browserTools(
		{
			registerTool: (t) => {
				tool = t;
			},
			getActiveTools: () => active,
			setActiveTools: (names) => {
				active = names;
			},
		},
		async (...args) => {
			calls.push(args);
			return '{"outcome":"ok","tabs":[]}';
		}
	);
	expect(toolRoute({ profile: "p_demo", ssh: "-oProxyCommand" })).toBeUndefined();
	bind.enable("brwsr-bridge", { profile: "p_demo", ssh: "laptop" }, nativeId);
	const invoke = (session) =>
		tool.execute("id", { op: "tabs" }, undefined, undefined, { sessionManager: { getSessionId: () => session } });
	await expect(invoke("another-session")).rejects.toThrow("Run /browser");
	expect(calls).toEqual([]);
	expect(await invoke(nativeId)).toMatchObject({ content: [{ type: "text", text: '{"outcome":"ok","tabs":[]}' }] });
	expect(calls).toEqual([["brwsr-bridge", { profile: "p_demo", ssh: "laptop" }, { op: "tabs" }, undefined]]);
	bind.off();
	await expect(invoke(nativeId)).rejects.toThrow("Run /browser");
});
