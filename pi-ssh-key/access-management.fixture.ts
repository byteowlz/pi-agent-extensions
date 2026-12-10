/** Isolated actual-extension fixture. Parent supplies only synthetic HOME and SSH agent. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AccessRequest, AccessResult } from "../runtime-interactions/access-management.js";
import { accessResultMatches } from "../runtime-interactions/access-management.js";
import {
	PRIVATE_CONTROL_EVENT,
	PRIVATE_UI_EVENT,
	type PrivateControlCall,
	type PrivateUiCall,
} from "../runtime-interactions/private-ui.js";
import sshKeys from "./index.js";

const callbacks = new Map<string, ((value: unknown) => void)[]>();
const owner = { key: {}, signal: new AbortController().signal };
const lifecycle = new Map<string, ((event: unknown, ctx: ExtensionContext) => Promise<void> | void)[]>();
const events = {
	on(name: string, cb: (value: unknown) => void) {
		callbacks.set(name, [...(callbacks.get(name) ?? []), cb]);
	},
	emit(name: string, value: unknown) {
		for (const cb of callbacks.get(name) ?? []) cb(value);
	},
};
let prompts = 0;
events.on(PRIVATE_UI_EVENT, (value) => {
	const call = value as PrivateUiCall;
	prompts++;
	call.onOwner?.(owner);
	call.response = Promise.resolve(
		call.prompt.kind === "secret" ? { kind: "secret", value: "synthetic-management-passphrase" } : { kind: "choice", id: "apply" }
	);
});
const pi = {
	events,
	on(name: string, cb: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) {
		lifecycle.set(name, [...(lifecycle.get(name) ?? []), cb]);
	},
	registerTool() {},
	registerCommand() {},
} as unknown as ExtensionAPI;
sshKeys(pi);
const context = {
	cwd: process.cwd(),
	mode: "rpc",
	hasUI: false,
	ui: { setStatus() {}, notify() {} },
} as unknown as ExtensionContext;
async function request(request: AccessRequest): Promise<AccessResult> {
	const call: PrivateControlCall<ExtensionContext> = {
		namespace: "access",
		action: "request",
		params: { request },
		context,
		signal: owner.signal,
		owner,
	};
	events.emit(PRIVATE_CONTROL_EVENT, call);
	if (!call.response) throw Error("Provider did not handle fixture request");
	const result = await call.response;
	if (!accessResultMatches(request, result)) throw Error("Provider result violated selected intent");
	return result;
}
const read = await request({ kind: "snapshot", area: "keys" });
if (read.outcome !== "ok" || read.snapshot?.kind !== "keys" || read.snapshot.keys.length !== 2)
	throw Error("Synthetic key inventory missing");
const load = await request({
	kind: "keys_load",
	expected: read.snapshot.revision,
	key_ids: read.snapshot.keys.map((key) => key.id),
	ttl_seconds: 60,
});
if (load.outcome !== "ok" || load.snapshot?.kind !== "keys" || !load.snapshot.keys.every((key) => key.loaded && key.managed))
	throw Error(`Fixture load outcome ${load.outcome}`);
const first = load.snapshot.keys[0];
const second = load.snapshot.keys[1];
const remove = await request({ kind: "keys_unload", expected: load.snapshot.revision, key_ids: [first.id] });
if (
	remove.outcome !== "ok" ||
	remove.snapshot?.kind !== "keys" ||
	remove.snapshot.keys.find((key) => key.id === first.id)?.loaded ||
	!remove.snapshot.keys.find((key) => key.id === second.id)?.loaded
)
	throw Error(`Fixture removal outcome ${remove.outcome}`);
for (const cb of lifecycle.get("session_shutdown") ?? []) await cb({}, context);
console.log(
	JSON.stringify({
		status: "passed",
		keys: 2,
		loaded: load.applied.length,
		removed: remove.applied.length,
		privatePrompts: prompts,
		secretInMetadata: JSON.stringify([read, load, remove]).includes("synthetic-management-passphrase"),
	})
);
