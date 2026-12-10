import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "./index.js";

type Params = { reason: string; key_path?: string; approval_timeout_seconds: number; access_ttl_seconds: number };
type Execute = (id: string, params: Params, signal: AbortSignal, update: undefined, ctx: ExtensionContext) => Promise<unknown>;
type Component = { handleInput(data: string): void; render(width: number): string[]; dispose?(): void };
type Factory = (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component;
const scenario = process.env.FIXTURE_CASE;
const home = process.env.HOME as string;
const key = join(home, ".ssh", "requested");
const secret = scenario === "wrong-passphrase" ? "wrong-fixture-value" : "fixture-only-passphrase";
const controller = new AbortController();
const shutdown: (() => Promise<void>)[] = [];
let execute: Execute | undefined;
let forHost: ((value: unknown) => void) | undefined;
let approvalClosed = false;
let customClosed = false;
let component: Component | undefined;
let customKind = "";
let error = "";

const ignore = () => undefined;
function captureRequest(tool: { name: string; execute: Execute }) {
	if (tool.name === "request_ssh_access") execute = tool.execute;
}

extension({
	events: {
		on(name: string, handler: (value: unknown) => void) {
			if (name === "pi-ssh-key:request-for-host/v1") forHost = handler;
		},
		emit: ignore,
	},
	registerCommand: ignore,
	registerTool: captureRequest,
	on(name: string, handler: () => Promise<void>) {
		if (name === "session_shutdown") shutdown.push(handler);
	},
} as unknown as ExtensionAPI);

const ctx = {
	cwd: home,
	mode: "tui",
	hasUI: true,
	ui: {
		setStatus: ignore,
		notify: ignore,
		select(_title: string, _options: string[], options?: { signal?: AbortSignal; timeout?: number }) {
			if (scenario === "host-request") return Promise.resolve("requested");
			assert.equal(scenario, "picker-expiry");
			customKind = "picker";
			return new Promise<string | undefined>((resolve) =>
				options?.signal?.addEventListener(
					"abort",
					() => {
						customClosed = true;
						resolve(undefined);
					},
					{ once: true }
				)
			);
		},
		confirm(_title: string, _message: string, options?: { signal?: AbortSignal; timeout?: number }) {
			if (scenario === "approval-expiry" || scenario === "approval-cancel") {
				if (scenario === "approval-cancel") setTimeout(() => controller.abort(), 5);
				return new Promise<boolean>((resolve) => {
					options?.signal?.addEventListener(
						"abort",
						() => {
							approvalClosed = true;
							resolve(false);
						},
						{ once: true }
					);
				});
			}
			approvalClosed = true;
			return Promise.resolve(scenario !== "deny");
		},
		custom(factory: Factory) {
			return new Promise<unknown>((resolve) => {
				component = factory({ requestRender: ignore }, { fg: (_color: string, text: string) => text }, {}, (value) => {
					customClosed = true;
					component?.dispose?.();
					resolve(value);
				});
				customKind = component.render(200).join("\n").includes("Load ssh key(s)") ? "picker" : "passphrase";
				if (customKind === "picker") {
					assert.equal(scenario, "picker-expiry");
					component.handleInput(" "); // An expiry must not confirm a selected key.
					return;
				}
				component.handleInput(secret);
				const screen = component.render(200).join("\n");
				assert(!screen.includes(secret), "masked UI must not render its secret");
				assert(screen.includes("•".repeat(secret.length)));
				if (scenario === "passphrase-expiry") return;
				if (scenario === "passphrase-cancel") {
					setTimeout(() => controller.abort(), 5);
					return;
				}
				component.handleInput("\r");
			});
		},
	},
} as unknown as ExtensionContext;

function ssh(args: string[]) {
	return spawnSync("ssh-add", args, { env: process.env, encoding: "utf8" });
}
function fingerprint(path: string) {
	const result = spawnSync("ssh-keygen", ["-lf", `${path}.pub`], { encoding: "utf8" });
	assert.equal(result.status, 0);
	return result.stdout.split(/\s+/)[1];
}

try {
	assert(execute);
	try {
		if (scenario === "host-request") {
			let result: Promise<boolean> | undefined;
			forHost?.({
				host: "fixture",
				ctx,
				accept: (value: Promise<boolean>) => {
					result = value;
				},
			});
			assert.equal(await result, true);
		} else
			await execute(
				"fixture",
				{
					reason: "Isolated encrypted-key UI regression",
					...(scenario === "picker-expiry" ? {} : { key_path: key }),
					approval_timeout_seconds: scenario === "success" ? 10 : 2,
					access_ttl_seconds: 1,
				},
				controller.signal,
				undefined,
				ctx
			);
	} catch (failure) {
		error = failure instanceof Error ? failure.message : "unknown";
	}
	if (scenario === "host-request") {
		assert.equal(error, "");
		assert(approvalClosed && customClosed);
		assert(ssh(["-l"]).stdout.includes(fingerprint(key)));
		ssh(["-d", key]);
	} else if (scenario === "success") {
		assert.equal(error, "");
		assert(approvalClosed && customClosed);
		const listing = ssh(["-l"]);
		assert.equal(listing.status, 0);
		assert(listing.stdout.includes(fingerprint(key)));
		assert(!listing.stdout.includes(fingerprint(join(home, "ssh-add"))), "unapproved cwd/ssh-add must not load");
		assert.equal(listing.stdout.trim().split("\n").length, 1);
		await new Promise((resolve) => setTimeout(resolve, 1300));
		assert.equal(ssh(["-l"]).status, 1, "approved identity must expire");
	} else {
		assert(error, "a denied/expired/cancelled request must not succeed");
		if (scenario?.endsWith("expiry")) assert(error.includes("expired"), error);
		if (scenario?.endsWith("cancel")) assert(error.includes("cancelled"), error);
		if (scenario?.startsWith("approval")) assert(approvalClosed, "expired approval dialog remains visible");
		if (scenario?.startsWith("passphrase") || scenario === "picker-expiry") {
			assert(customClosed, "expired custom dialog remains visible");
			assert.equal(customKind, scenario === "picker-expiry" ? "picker" : "passphrase");
			component?.handleInput("\r"); // Late input cannot restart the continuation.
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(ssh(["-l"]).status, 1, "no identity may be added after failed approval");
	}
	assert(!error.includes(secret), "public failure must not reveal the secret");
	console.log(JSON.stringify({ scenario, ok: true }));
} finally {
	for (const stop of shutdown) await stop();
}
