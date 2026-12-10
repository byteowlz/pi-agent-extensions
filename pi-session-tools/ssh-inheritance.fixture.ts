import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import sshExtension from "../pi-ssh-key/index.js";
import sessionExtension from "./index.js";

type Execute = (
	id: string,
	params: unknown,
	signal: undefined,
	update: undefined,
	ctx: ExtensionContext
) => Promise<{ structuredContent?: { ok?: boolean; spawned?: boolean } }>;
const home = process.env.HOME as string;
const key = join(home, "parent-key");
let composition = "";
const tools = new Map<string, Execute>();
const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
const events = new Map<string, ((event: unknown, ctx: ExtensionContext) => Promise<void>)[]>();
const pi = {
	registerTool(tool: { name: string; execute: Execute }) {
		tools.set(tool.name, tool.execute);
	},
	registerCommand(name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
		commands.set(name, command.handler);
	},
	on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) {
		events.set(name, [...(events.get(name) ?? []), handler]);
	},
	registerShortcut() {
		/* No live UI. */
	},
	sendMessage() {
		/* No model turns. */
	},
	sendUserMessage(text: string) {
		composition = text; // capture only; no model turns
	},
	events: { on: () => () => undefined, emit: () => undefined }, // no controller: use the isolated local protected UI
} as unknown as ExtensionAPI;
const ctx = {
	cwd: home,
	mode: "tui",
	hasUI: true,
	isIdle: () => true,
	model: { provider: "fixture", id: "m" },
	sessionManager: {
		getSessionId: () => "11111111-1111-4111-8111-111111111111",
		getSessionFile: () => null,
		getEntries: () => [],
	},
	ui: {
		notify() {
			/* No live notifications. */
		},
		setStatus() {
			/* No live status. */
		},
		confirm: async () => true,
		custom(
			factory: (
				tui: unknown,
				theme: unknown,
				kb: unknown,
				done: (value: string | null) => void
			) => { handleInput(data: string): void }
		) {
			return new Promise<string | null>((resolve) => {
				const component = factory(
					{
						requestRender() {
							/* No live renderer. */
						},
					},
					{},
					{},
					resolve
				);
				component.handleInput("fixture-parent-passphrase");
				component.handleInput("\r");
			});
		},
	},
} as unknown as ExtensionContext;
function ssh(args: string[], env: NodeJS.ProcessEnv = process.env) {
	return spawnSync("ssh-add", args, { env, encoding: "utf8" });
}
async function grant(ttl: number) {
	const response = await tools.get("request_ssh_access")?.(
		"grant",
		{ reason: "Synthetic parent grant inheritance", key_path: key, approval_timeout_seconds: 10, access_ttl_seconds: ttl },
		undefined,
		undefined,
		ctx
	);
	assert.equal(response?.structuredContent?.ok, true);
}

try {
	sshExtension(pi);
	sessionExtension(pi);
	for (const handler of events.get("session_start") ?? []) await handler({}, ctx);
	assert(!process.env.SSH_AUTH_SOCK, "fixture must not inherit a real agent");
	await grant(5);
	const grantedAt = Date.now();
	await new Promise((resolve) => setTimeout(resolve, 1500));
	const parentSocket = process.env.SSH_AUTH_SOCK;
	assert(parentSocket);
	if (["pi", "agy"].includes(process.env.FIXTURE_HANDOFF ?? "")) {
		await commands.get("handoff")?.(process.env.FIXTURE_HANDOFF === "agy" ? "--agent agy" : ".", ctx);
		const requestId = /requestId: ([0-9a-f-]+)/.exec(composition)?.[1];
		assert(requestId, "manual handoff must prepare a request");
		const response = await tools.get("handoff")?.(
			"handoff",
			{ requestId, briefing: "Sign the synthetic challenge." },
			undefined,
			undefined,
			ctx
		);
		assert.equal(response?.structuredContent?.ok, true);
	} else {
		const response = await tools.get("subagent")?.(
			"spawn",
			{ task: "Sign the synthetic challenge", model: "fixture/m" },
			undefined,
			undefined,
			ctx
		);
		assert.equal(response?.structuredContent?.spawned, true);
	}
	const env = JSON.parse(readFileSync(join(home, "tab-env.json"), "utf8"));
	assert.equal(env.SSH_AUTH_SOCK, parentSocket, "child must inherit caller, not daemon socket");
	assert.equal(env.SSH_AGENT_PID, "", "child must not claim parent process ownership");
	assert(!env.PI_SSH_KEY_PASS, "no passphrase forwarding");
	const result = JSON.parse(readFileSync(join(home, "child-result.json"), "utf8"));
	assert.equal(result.signStatus, 0, "child must sign with the parent's approved key without another unlock");
	const fp = spawnSync("ssh-keygen", ["-lf", `${key}.pub`], { encoding: "utf8" }).stdout.split(/\s+/)[1];
	assert(result.identities.includes(fp));
	assert.equal(result.identities.trim().split("\n").length, 1, "daemon's unrelated key must not leak to child");
	assert.equal(ssh(["-l"]).status, 0, "child exit must leave parent agent intact");
	await new Promise((resolve) => setTimeout(resolve, Math.max(0, grantedAt + 5300 - Date.now())));
	assert.equal(ssh(["-l"], env).status, 1, "inherited key must expire without renewing TTL");
	await grant(60);
	assert.equal(ssh(["-l"], env).status, 0);
	await commands.get("ssh-key-unload")?.("", ctx);
	assert.notEqual(ssh(["-l"], env).status, 0, "parent revocation must revoke child access");
	console.log("SSH inheritance verified");
} finally {
	for (const handler of events.get("session_shutdown") ?? []) await handler({}, ctx);
}
