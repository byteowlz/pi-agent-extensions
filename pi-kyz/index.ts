/** Human-only task credential entry; explicit local shell release, never ambient vault export. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBashTool, createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	PRIVATE_CONTROL_EVENT,
	type PrivateControlCall,
	type PrivateUiOwner,
	presentPrivateUi,
} from "../runtime-interactions/private-ui.js";
import { credentialManagement } from "./access-management.js";
import {
	type SavedDraft,
	type SavedPorts,
	addSavedCredential,
	approveSavedSelection,
	pickerFailureMessage,
} from "./add-saved.js";
import { FlowStopped, credentialFlow, unlockVault } from "./flow.js";
import { askVariableName, fieldLabel, pickSavedField } from "./picker-prompt.js";
import { presentLocal } from "./prompt.js";
import { CredentialScope, PROMPT_TIMEOUT_CAP, SCOPE_WINDOW_CAP } from "./scope.js";
import { type SecretValue, scrubText, scrubValue } from "./scrub.js";
import { type SecretRequest, SecretSession, validateRequest } from "./session.js";
import { secretStream } from "./stream.js";
import { VaultPool } from "./vault-pool.js";
import type { VaultOptions } from "./vault.js";

type ShellResult = Awaited<ReturnType<ReturnType<typeof createBashTool>["execute"]>>;

function cleanShellResult(result: ShellResult, secrets: readonly SecretValue[]): ShellResult {
	return {
		...result,
		content: result.content.map((c) => (c.type === "text" ? { ...c, text: scrubText(c.text, secrets) } : c)),
		details: scrubValue(result.details, secrets) as typeof result.details,
		...(result.structuredContent !== undefined
			? { structuredContent: scrubValue(result.structuredContent, secrets) as typeof result.structuredContent }
			: {}),
	};
}

/** State is deliberately per extension instance, never module-global or restored from history. */
export default function (pi: ExtensionAPI, vaultOptions: VaultOptions = {}) {
	let session = new SecretSession();
	let lifetime = new AbortController();
	let pending: { name: string; controller: AbortController } | undefined;
	let savedDraft: SavedDraft | undefined;
	const vaults = new VaultPool(vaultOptions);
	let localOwner: PrivateUiOwner = { key: {}, signal: lifetime.signal };
	const reset = () => {
		lifetime.abort();
		pending?.controller.abort();
		pending = undefined;
		savedDraft = undefined;
		vaults.close();
		session.forget();
		session = new SecretSession();
		lifetime = new AbortController();
		localOwner = { key: {}, signal: lifetime.signal };
	};
	pi.on("session_start", reset);
	pi.on("session_shutdown", reset);
	pi.on("session_before_switch", reset);
	pi.on("session_before_fork", reset);
	pi.on("session_tree", reset);

	/** `expected`: present only to that controller; no local fallback, no other owner. */
	const request = async (
		input: SecretRequest,
		ctx: ExtensionContext,
		signal?: AbortSignal,
		reuseExisting = true,
		expected?: PrivateUiOwner
	) => {
		let spec: SecretRequest;
		try {
			spec = validateRequest(input);
		} catch {
			return { status: "invalid" as const };
		}
		if (pending) return { status: "busy" as const };
		if (signal?.aborted) return { status: "cancelled" as const };
		const active = reuseExisting && spec.ttl_seconds === undefined && session.status().find((g) => g.name === spec.name);
		if (active) return { status: "granted" as const, ...active, reused: true, delivery: "session-shell-environment" as const };
		const owner = session;
		const token = { name: spec.name, controller: new AbortController() };
		pending = token;
		const scope = new CredentialScope(lifetime.signal, token.controller, signal, () => owner === session);
		// A different presenting owner then invalidates the request instead of answering it.
		if (expected) scope.bind(expected);
		try {
			const answer = await credentialFlow(spec, {
				signal: scope.signal,
				check: scope.check,
				ask: async (prompt) => {
					const bounded = { ...prompt, timeoutMs: scope.remaining() };
					return await presentPrivateUi(pi.events, {
						prompt: bounded,
						signal: scope.signal,
						onOwner: scope.bind,
						local: (ownedSignal) => {
							if (expected) return Promise.resolve({ kind: "unavailable" as const });
							scope.local(localOwner);
							return presentLocal(ctx, bounded, ownedSignal);
						},
					});
				},
				vault: async () => {
					scope.check();
					try {
						return await vaults.get(spec.name, {
							cwd: ctx.cwd,
							owner: scope.custody(localOwner),
							lifetime: lifetime.signal,
							request: scope.signal,
						});
					} catch {
						throw new FlowStopped("unavailable");
					}
				},
			});
			scope.check();
			if (answer.kind === "stored") return { status: "stored" as const, name: spec.name, storage: "encrypted-vault" as const };
			const receipt = owner.grant(spec, answer.value);
			return { status: "granted" as const, ...receipt, stored: answer.stored, delivery: "session-shell-environment" as const };
		} catch (error) {
			// UI/child errors can contain submitted input. Only fixed public reasons escape.
			if (scope.expired) return { status: "expired" as const };
			if (scope.cancelled) return { status: "cancelled" as const };
			return { status: error instanceof FlowStopped ? error.status : ("failed" as const) };
		} finally {
			scope.close();
			if (pending === token) pending = undefined;
		}
	};

	const forget = (name: string) => {
		if (name === "all" || name === pending?.name) pending?.controller.abort();
		session.forget(name === "all" ? undefined : name);
		vaults.close(name === "all" ? undefined : name);
		return { status: "forgotten" as const, scope: "future-injection-only" as const };
	};
	// The phone's Keys panel: value-free listing, exact forget, and a provide that
	// runs the same protected flow as /kyz-set for the calling controller only.
	const manageCredentials = credentialManagement<ExtensionContext>(() => lifetime.signal, {
		inventory: () => session.inventory(),
		provide: async (spec, ctx, signal, owner) =>
			(await request({ ...spec, reason: "Provided by the Session controller from the Keys panel" }, ctx, signal, false, owner))
				.status,
		forget: (name) => {
			forget(name);
		},
	});
	pi.events?.on?.(PRIVATE_CONTROL_EVENT, (value) => {
		if (value && typeof value === "object") manageCredentials(value as PrivateControlCall<ExtensionContext>);
	});
	pi.events?.on?.(PRIVATE_CONTROL_EVENT, (value) => {
		if (!value || typeof value !== "object") return;
		const call = value as PrivateControlCall<ExtensionContext>;
		if (call.namespace !== "kyz" || call.response) return;
		call.response = (async () => {
			if (!call.context || call.signal.aborted) return { status: "cancelled" };
			if (call.action === "request") return request(call.params as unknown as SecretRequest, call.context, call.signal);
			if (call.action === "status" && Object.keys(call.params).length === 0) return { status: "ok", grants: session.status() };
			if (call.action === "capabilities" && Object.keys(call.params).length === 0)
				return {
					status: "available",
					actions: ["request", "status", "forget"],
					storage: "personal-vault-agent-env-value",
					delivery: "agent-bash-and-native-user-bash",
					default_lifetime: "session",
					saved_picker: "native-kyz-add-command",
					explicit_timeout_seconds: { minimum: 1, maximum: 3600 },
				};
			if (call.action === "forget" && Object.keys(call.params).length === 1 && typeof call.params.name === "string") {
				try {
					if (call.params.name !== "all") validateRequest({ name: call.params.name, reason: "Human revocation" });
				} catch {
					return { status: "invalid" };
				}
				return forget(call.params.name);
			}
			return { status: "invalid" };
		})();
	});

	pi.registerTool({
		name: "request_secret",
		label: "Request Credential",
		description:
			"Ask the human for one task credential outside chat using protected entry in the TUI or a negotiated pi-tui-rpc controller. No value argument or returned secret. Explicit compatibility release to this Pi session's future agent bash tool and native ! commands for the rest of this session by default, or an explicitly requested timeout; commands can read/transmit it. Not broker isolation, provider-token expiry or OS confinement. Choose session-only entry or encrypted create-only storage/reuse of personal agent/ENV_NAME#value. Vault unlock is separate from fresh release approval; no shared CLI session or automatic full-vault loading. Clients without protected entry fail closed.",
		promptSnippet: "Request a task credential through a masked human-only dialog, never chat",
		promptGuidelines: [
			"Keep reason to one short sentence about the task. Do not include storage advice, setup instructions or claims about account entitlements.",
			"The human can use /kyz-add to select any saved personal-vault field into this session. Do not enumerate the vault or ask them to paste values in chat.",
			"Use request_secret for missing credentials. Supply only the environment variable name and reason, never a secret value. Omit ttl_seconds for session-long access; set it only when the human explicitly requests a timeout. Reuse available session credentials without asking again. Do not ask for credentials in chat. A decline is not permission to try a different collection path.",
		],
		executionMode: "sequential",
		parameters: Type.Object(
			{
				name: Type.String({
					pattern: "^[A-Z][A-Z0-9_]{1,63}$",
					description: "Exact credential environment variable, e.g. SERVICE_API_KEY; no shell/runtime configuration names",
				}),
				reason: Type.String({
					minLength: 1,
					maxLength: 500,
					description: "Explain what needs this credential; not an authorization assertion",
				}),
				ttl_seconds: Type.Optional(
					Type.Integer({
						minimum: 1,
						maximum: 3600,
						description:
							"Optional explicitly requested timeout in seconds; omit for the rest of this session. Cannot recall values already released",
					})
				),
			},
			{ additionalProperties: false }
		),
		async execute(_id, params, signal, _update, ctx) {
			const receipt = await request(params, ctx, signal);
			return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: receipt };
		},
	});

	pi.on("tool_result", (event) => {
		const secrets = session.redactions;
		if (!secrets.length) return;
		return {
			content: event.content.map((c) => (c.type === "text" ? { ...c, text: scrubText(c.text, secrets) } : c)),
			details: scrubValue(event.details, secrets),
			...(event.structuredContent !== undefined
				? { structuredContent: scrubValue(event.structuredContent, secrets) as typeof event.structuredContent }
				: {}),
		};
	});

	const baseBash = createBashTool(process.cwd());
	pi.registerTool({
		...baseBash,
		description: `${baseBash.description}\nOnly credentials explicitly supplied through request_secret in this Pi session are added. No automatic vault enumeration. Output scrubbing is best effort, not an exfiltration barrier.`,
		async execute(id, params, signal, onUpdate, ctx) {
			const owner = session;
			const local = createLocalBashOperations();
			const tool = createBashTool(ctx.cwd, {
				operations: {
					exec: async (command, cwd, options) => {
						const stream = secretStream(owner.redactions, options.onData);
						try {
							return await local.exec(command, cwd, { ...options, onData: stream.write });
						} finally {
							stream.end();
						}
					},
				},
				spawnHook: ({ command, cwd, env }) => {
					const injected = { ...env };
					if (owner === session) for (const { name, value } of owner.entries()) injected[name] = value;
					return { command, cwd, env: injected };
				},
			});
			try {
				const result = await tool.execute(
					id,
					params,
					signal,
					onUpdate && ((r) => onUpdate(cleanShellResult(r, owner.redactions)))
				);
				return cleanShellResult(result, owner.redactions);
			} catch {
				throw new Error("Shell execution failed; credential-bearing diagnostics withheld.");
			}
		},
	});

	pi.on("user_bash", () => {
		const owner = session;
		const local = createLocalBashOperations();
		return {
			operations: {
				exec: async (command, cwd, options) => {
					const env = { ...options.env };
					if (owner === session) for (const { name, value } of owner.entries()) env[name] = value;
					const stream = secretStream(owner.redactions, options.onData);
					try {
						return await local.exec(command, cwd, { ...options, env, onData: stream.write });
					} catch {
						throw new Error("Shell execution failed; credential-bearing diagnostics withheld.");
					} finally {
						stream.end();
					}
				},
			},
		};
	});

	pi.on("before_agent_start", (event) => {
		const names = session.entries().map(({ name }) => `$${name}`);
		if (!names.length) return;
		return {
			systemPrompt: `${event.systemPrompt}\nTask credentials available to local bash: ${names.join(", ")}. Use variable references, never print or inspect their values. Scrubbing is best effort, not a security boundary.`,
		};
	});
	pi.registerCommand("kyz", {
		description: "Show active task credential names/expiry, never values",
		handler: async (_args, ctx) => {
			const grants = session.status();
			ctx.ui.notify(
				grants.length
					? grants.map((g) => `${g.name} ${g.expires_at === null ? "for this session" : `until ${g.expires_at}`}`).join("\n")
					: "No keys added. Use /kyz-add to choose a saved field, or /kyz-set ENV_NAME to enter a new key.",
				"info"
			);
		},
	});
	pi.registerCommand("kyz-add", {
		description: "Fuzzy-pick any saved personal-vault field: /kyz-add [search] [--timeout SECONDS]",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				ctx.ui.notify(
					"The saved-key picker needs the native Pi TUI. Use request_secret with an exact name from other clients.",
					"warning"
				);
				return;
			}
			if (pending) {
				ctx.ui.notify("Another key request is already open. Finish or cancel it first.", "warning");
				return;
			}
			const owner = session;
			const token = { name: "", controller: new AbortController() };
			pending = token;
			const scope = new CredentialScope(lifetime.signal, token.controller, ctx.signal, () => owner === session, SCOPE_WINDOW_CAP);
			scope.local(localOwner);
			try {
				const result = await addSavedCredential(args, {
					signal: scope.signal,
					check: scope.check,
					vault: () =>
						vaults.picker({ cwd: ctx.cwd, owner: scope.custody(localOwner), lifetime: lifetime.signal, request: scope.signal }),
					ask: async (prompt) => {
						const bounded = { ...prompt, timeoutMs: Math.min(scope.remaining(), PROMPT_TIMEOUT_CAP) };
						return await presentPrivateUi(pi.events, {
							prompt: bounded,
							signal: scope.signal,
							onOwner: scope.bind,
							local: (signal) => presentLocal(ctx, bounded, signal),
						});
					},
					pick: (items, query) => pickSavedField(ctx, items, query, scope.signal),
					onDraft: (draft) => {
						savedDraft = draft;
					},
					name: (suggestion) => askVariableName(ctx, suggestion, scope.signal, () => scope.remaining()),
					onName: (name) => {
						scope.check();
						token.name = name;
					},
				});
				scope.check();
				const receipt = owner.grant(result.request, result.value);
				savedDraft = undefined;
				ctx.ui.notify(
					`${receipt.name} added ${result.request.ttl_seconds === undefined ? "for this session" : `for ${result.request.ttl_seconds} seconds`}. Values stay out of chat.`,
					"info"
				);
			} catch (error) {
				vaults.closePicker();
				const failure = pickerFailureMessage(error);
				if (error instanceof FlowStopped && (error.status === "conflict" || error.status === "missing")) savedDraft = undefined;
				else if (savedDraft) failure.message += " Run /kyz-retry to reopen this choice.";
				ctx.ui.notify(failure.message, failure.type);
			} finally {
				scope.close();
				if (pending === token) pending = undefined;
			}
		},
	});
	pi.registerCommand("kyz-retry", {
		description: "Reopen the last saved-field choice with its proposed name (/kyz-add to choose differently)",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				ctx.ui.notify(
					"The saved-key picker needs the native Pi TUI. Use request_secret with an exact name from other clients.",
					"warning"
				);
				return;
			}
			if (pending) {
				ctx.ui.notify("Another key request is already open. Finish or cancel it first.", "warning");
				return;
			}
			const draft = savedDraft;
			if (!draft) {
				ctx.ui.notify("No saved-field choice to reopen. Use /kyz-add to pick one.", "info");
				return;
			}
			const owner = session;
			const token = { name: "", controller: new AbortController() };
			pending = token;
			const scope = new CredentialScope(lifetime.signal, token.controller, ctx.signal, () => owner === session, SCOPE_WINDOW_CAP);
			scope.local(localOwner);
			try {
				const ports: Pick<SavedPorts, "signal" | "check" | "vault" | "ask" | "name" | "onName"> = {
					signal: scope.signal,
					check: scope.check,
					vault: () =>
						vaults.picker({ cwd: ctx.cwd, owner: scope.custody(localOwner), lifetime: lifetime.signal, request: scope.signal }),
					ask: async (prompt) => {
						const bounded = { ...prompt, timeoutMs: Math.min(scope.remaining(), PROMPT_TIMEOUT_CAP) };
						return await presentPrivateUi(pi.events, {
							prompt: bounded,
							signal: scope.signal,
							onOwner: scope.bind,
							local: (signal) => presentLocal(ctx, bounded, signal),
						});
					},
					name: (suggestion) => askVariableName(ctx, suggestion, scope.signal, () => scope.remaining()),
					onName: (name) => {
						scope.check();
						token.name = name;
					},
				};
				await unlockVault(ports, {
					kind: "secret",
					title: "Unlock your kyz vault",
					message: `Enter your vault password to finish adding from ${fieldLabel(draft.selection)}. The value is released only after you approve; names are never values.`,
					maxBytes: 16_384,
					timeoutMs: 120_000,
				});
				const result = await approveSavedSelection(ports, draft);
				scope.check();
				const receipt = owner.grant(result.request, result.value);
				savedDraft = undefined;
				ctx.ui.notify(
					`${receipt.name} added ${result.request.ttl_seconds === undefined ? "for this session" : `for ${result.request.ttl_seconds} seconds`}. Values stay out of chat.`,
					"info"
				);
			} catch (error) {
				vaults.closePicker();
				const failure = pickerFailureMessage(error);
				if (error instanceof FlowStopped && (error.status === "conflict" || error.status === "missing")) savedDraft = undefined;
				ctx.ui.notify(failure.message, failure.type);
			} finally {
				scope.close();
				if (pending === token) pending = undefined;
			}
		},
	});
	pi.registerCommand("kyz-set", {
		description: "Provide a session credential outside chat: /kyz-set ENV_NAME (no value argument)",
		handler: async (args, ctx) => {
			const receipt = await request({ name: args.trim(), reason: "Human-provided task credential" }, ctx, ctx.signal, false);
			ctx.ui.notify(`Credential request: ${receipt.status}`, "info");
		},
	});
	pi.registerCommand("kyz-forget", {
		description: "Stop future injection: /kyz-forget ENV_NAME or /kyz-forget all; cannot recall child plaintext",
		handler: async (args, ctx) => {
			const name = args.trim();
			if (!name) {
				ctx.ui.notify("Usage: /kyz-forget ENV_NAME|all", "info");
				return;
			}
			forget(name);
			ctx.ui.notify("Future injection stopped. Already-started commands and received plaintext are unaffected.", "info");
		},
	});
}
