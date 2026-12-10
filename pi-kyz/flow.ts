/** Private values in this module are never tool/control replies. */
import type { PrivatePrompt, PrivateUiResult } from "../runtime-interactions/private-ui.js";
import { MAX_SECRET_BYTES, type SecretRequest } from "./session.js";
import type { VaultField } from "./vault.js";

export class FlowStopped extends Error {
	constructor(readonly status: "declined" | "unavailable" | "missing" | "conflict") {
		super("Credential interaction stopped.");
	}
}
export interface FlowPorts {
	signal: AbortSignal;
	ask(prompt: PrivatePrompt): Promise<PrivateUiResult>;
	vault(): Promise<Pick<VaultField, "call">>;
	check(): void;
}
const releaseLifetime = (spec: SecretRequest) =>
	spec.ttl_seconds === undefined
		? "for the rest of this session"
		: `for ${spec.ttl_seconds} ${spec.ttl_seconds === 1 ? "second" : "seconds"}`;

export const sessionPrompt = (spec: SecretRequest): Extract<PrivatePrompt, { kind: "secret" }> => ({
	kind: "secret",
	title: `Enter ${spec.name}`,
	message: `The agent can use this key in terminal commands ${releaseLifetime(spec)}. It won't be saved. Its commands can copy or send the key; stopping access won't remove copies. Press Enter to allow access. Agent's reason: ${spec.reason}`,
	maxBytes: MAX_SECRET_BYTES,
	timeoutMs: 120_000,
});
export async function askPrivateStep(ports: Pick<FlowPorts, "ask" | "check">, prompt: PrivatePrompt) {
	ports.check();
	const answer = await ports.ask(prompt);
	ports.check();
	if (answer.kind === "unavailable") throw new FlowStopped("unavailable");
	if (answer.kind === "cancel") throw new FlowStopped("declined");
	return answer;
}
async function choose(ports: FlowPorts, title: string, message: string, options: Array<{ id: string; label: string }>) {
	const answer = await askPrivateStep(ports, { kind: "choice", title, message, options, timeoutMs: 120_000 });
	if (answer.kind !== "choice" || !options.some((o) => o.id === answer.id)) throw new FlowStopped("unavailable");
	return answer.id;
}
async function enter(ports: Pick<FlowPorts, "ask" | "check">, prompt: Extract<PrivatePrompt, { kind: "secret" }>) {
	const answer = await askPrivateStep(ports, prompt);
	if (answer.kind !== "secret") throw new FlowStopped("unavailable");
	return answer.value;
}
type UnlockableVault = {
	call(
		request: { op: "status" } | { op: "unlock"; passphrase: string },
		signal: AbortSignal
	): Promise<{ status: string; locked?: boolean }>;
};
export async function unlockVault<Vault extends UnlockableVault>(
	ports: Pick<FlowPorts, "ask" | "check" | "signal"> & { vault(): Promise<Vault> },
	prompt: Extract<PrivatePrompt, { kind: "secret" }> = {
		kind: "secret",
		title: "Unlock your kyz vault",
		message:
			"Enter your vault password to get this key. The vault stays unlocked for up to five minutes. This does not give the agent access to the key or your vault password.",
		timeoutMs: 120_000,
		maxBytes: MAX_SECRET_BYTES,
	}
): Promise<Vault> {
	const vault = await ports.vault();
	ports.check();
	const state = await vault.call({ op: "status" }, ports.signal);
	ports.check();
	if (state.status !== "state") throw new FlowStopped("unavailable");
	if (state.locked) {
		const passphrase = await enter(ports, prompt);
		const result = await vault.call({ op: "unlock", passphrase }, ports.signal);
		ports.check();
		if (result.status !== "unlocked") throw new FlowStopped("unavailable");
	}
	return vault;
}
export const savedKeyCopy = (spec: SecretRequest, saved: boolean) => ({
	title: `Let the agent use ${spec.name}?`,
	message: `${saved ? "Your key is saved in kyz." : "Use this key from your personal kyz vault."} Allow use in terminal commands ${releaseLifetime(spec)}. The agent's commands can copy or send the key; stopping access will not remove copies. Agent's reason: ${spec.reason}`,
	options: [
		{ id: "allow", label: spec.ttl_seconds === undefined ? "Allow for this session" : `Allow ${releaseLifetime(spec)}` },
		{ id: "deny", label: saved ? "Keep saved, don't allow" : "Don't allow access" },
	],
});

export type PrivateFlowValue = { kind: "value"; value: string; stored: boolean } | { kind: "stored" };
export async function credentialFlow(spec: SecretRequest, ports: FlowPorts): Promise<PrivateFlowValue> {
	const mode = await choose(
		ports,
		`How do you want to provide ${spec.name}?`,
		"Choose a saved key, save a new one, or enter one without saving. You can decide whether to allow access after that.",
		[
			{ id: "reuse", label: "Use a saved key" },
			{ id: "save", label: "Save a new key" },
			{ id: "session", label: "Use without saving" },
			{ id: "decline", label: "Cancel" },
		]
	);
	if (mode === "decline") throw new FlowStopped("declined");
	if (mode === "session") return { kind: "value", value: await enter(ports, sessionPrompt(spec)), stored: false };
	const vault = await unlockVault(ports);
	let supplied: string | undefined;
	if (mode === "save") {
		supplied = await enter(ports, {
			kind: "secret",
			title: `Save ${spec.name} in kyz`,
			message:
				"This saves the key encrypted in your personal kyz vault. Saving does not give the agent access. You will choose that next. Existing keys will not be replaced.",
			maxBytes: MAX_SECRET_BYTES,
			timeoutMs: 120_000,
		});
		const result = await vault.call({ op: "create", value: supplied }, ports.signal);
		ports.check();
		if (result.status === "conflict") throw new FlowStopped("conflict");
		if (result.status !== "stored") throw new FlowStopped("unavailable");
	}
	const copy = savedKeyCopy(spec, mode === "save");
	const release = await choose(ports, copy.title, copy.message, copy.options);
	if (release !== "allow") {
		if (mode === "save") return { kind: "stored" };
		throw new FlowStopped("declined");
	}
	if (supplied !== undefined) return { kind: "value", value: supplied, stored: true };
	const result = await vault.call({ op: "read" }, ports.signal);
	ports.check();
	if (result.status === "absent") throw new FlowStopped("missing");
	if (result.status !== "value") throw new FlowStopped("unavailable");
	return { kind: "value", value: result.value, stored: false };
}
