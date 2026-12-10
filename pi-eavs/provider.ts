import { createHash } from "node:crypto";
import {
	type ApiKeyCredential,
	type Credential,
	type Model,
	type Provider,
	type ProviderStreams,
	type TranscriptContext,
	createProvider,
	lazyStream,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi, openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import {
	type EavsClassifier,
	type NativeApi,
	type Projection,
	projectCatalog,
	restoreCatalog,
	scopedKey,
	serverAddress,
	serverOrigin,
	unavailable,
} from "./catalog.js";
import { classifierDispatch } from "./classifier.js";
import { adaptPayload } from "./client-contract.js";
import { CompletionGuard } from "./completion-guard.js";
import { HttpPolicy } from "./http-policy.js";
import { CatalogError, type CatalogFetch, type TransportState, fetchCatalog, secureFetch } from "./transport.js";

/** One specific, safe sentence per failure stage: what happened and what to check. */
export function describeFailure(state: TransportState | undefined): string {
	switch (state?.stage) {
		case undefined:
			return "EAVS request was never sent: Pi failed while building it (SDK/request setup). Check for an extension or option that rewrites the request.";
		case "started":
			return "EAVS request was never sent: the request could not be prepared for transport.";
		case "refused":
			return "EAVS request blocked locally: its destination is not the saved EAVS server, or its HTTP exception was removed. Run /login.";
		case "cancelled":
			return "EAVS request cancelled before a response.";
		case "sending":
			return `EAVS request failed while sending (${state.bodyKiB} KiB) without a network error code.`;
		case "network":
			return `EAVS request failed with network error ${state.code ?? "(no code)"} after sending ${state.bodyKiB} KiB, before any HTTP response. ECONNRESET/EPIPE suggest the gateway or proxy closed the connection (for example a request size limit); ENOTFOUND/ECONNREFUSED/ETIMEDOUT point to DNS or reachability; certificate codes point to TLS trust.`;
		case "response":
			return state.status < 300
				? `EAVS returned HTTP ${state.status}, but the response stream failed or was cancelled.`
				: `EAVS request rejected with HTTP ${state.status} by the gateway or upstream.${
						state.detail ? ` Upstream said: "${state.detail}"` : ""
					}`;
	}
}

// Bundled Pi runtimes expose only embedded modules to extensions; the
// /api/* subpaths are not among them. The compat factories load lazily too.
const implementations: Record<NativeApi, ProviderStreams> = {
	"openai-completions": openAICompletionsApi(),
	"openai-responses": openAIResponsesApi(),
	"anthropic-messages": anthropicMessagesApi(),
};

// The picker/transcript uses gateway-qualified IDs; native codecs compare
// assistant provenance against the wire model before retaining tool IDs/signatures.
function nativeContext(context: TranscriptContext, gatewayId: string, native: Model<NativeApi>): TranscriptContext {
	return {
		...context,
		messages: context.messages.map((message) =>
			message.role === "assistant" &&
			message.provider === native.provider &&
			message.api === native.api &&
			message.model === gatewayId
				? { ...message, model: native.id }
				: message
		),
	};
}

function storedConnection(credential: Credential | undefined, allowHttpOrigins: readonly string[]) {
	if (credential?.type !== "api_key" || !credential.env?.EAVS_SERVER) return;
	try {
		const origin = serverOrigin(credential.env.EAVS_SERVER, allowHttpOrigins);
		const key = scopedKey(credential.key);
		const binding = `eavs-scope-v1:${createHash("sha256")
			.update(JSON.stringify([origin, key]))
			.digest("hex")}`;
		return { origin, key, binding };
	} catch {
		return;
	}
}

export interface CatalogSummary {
	models: number;
	classifiers: number;
	skipped: number;
	unknownPricing: number;
}

export interface EavsOptions {
	httpPolicy?: HttpPolicy;
	onCatalogSummary?: (summary: CatalogSummary) => void;
	onAuthChange?: (configured: boolean) => void;
	fetchCatalog?: CatalogFetch;
	/** Dependency injection for offline dispatch tests, not runtime configuration. */
	apis?: Record<NativeApi, ProviderStreams>;
}

function project(origin: string, value: unknown, allowHttpOrigins: readonly string[]): Projection {
	try {
		return projectCatalog(origin, value, allowHttpOrigins);
	} catch {
		throw new CatalogError("invalid");
	}
}

/** Gateway routing headers: the catalog provider pin (overriding callers) and
 * Pi's session id, which EAVS turns into a key-scoped upstream session. */
function gatewayHeaders(
	options: { headers?: Record<string, string | null>; sessionId?: string } | undefined,
	gatewayProvider: string
): Record<string, string | null> {
	return {
		...options?.headers,
		...(options?.sessionId ? { "x-session-affinity": options.sessionId } : {}),
		"X-Provider": gatewayProvider,
	};
}

export function eavsProvider(options: EavsOptions = {}): Provider<NativeApi> {
	const policy = options.httpPolicy ?? new HttpPolicy();
	const httpOrigins = (origin: string) => (origin.startsWith("http:") ? policy.origins() : []);
	const fetchMetadata: CatalogFetch = (origin, key, signal) =>
		(options.fetchCatalog ?? fetchCatalog)(origin, key, signal, httpOrigins(origin));
	const connection = (credential?: Credential) => {
		try {
			const origin = credential?.type === "api_key" && credential.env?.EAVS_SERVER;
			return storedConnection(credential, origin ? httpOrigins(serverAddress(origin)) : []);
		} catch {
			return;
		}
	};
	const apis = options.apis ?? implementations;
	const projectMetadata = (origin: string, value: unknown) => {
		const projection = project(origin, value, httpOrigins(origin));
		options.onCatalogSummary?.({
			models: projection.models.length,
			classifiers: projection.classifiers.length,
			skipped: projection.skipped,
			unknownPricing: projection.models.filter((m) => m.eavsPricing === "unknown").length,
		});
		return projection;
	};
	let models: Model<NativeApi>[] = [];
	let classifiers: EavsClassifier[] = [];
	let binding: string | undefined;
	const ownsKey = (origin: string, key: string) =>
		binding !== undefined && connection({ type: "api_key", key, env: { EAVS_SERVER: origin } })?.binding === binding;
	let pending: { binding: string; projection: Projection } | undefined;
	const auth = {
		apiKey: {
			name: "EAVS scoped virtual key",
			async login(
				interaction: Parameters<NonNullable<NonNullable<Provider["auth"]["apiKey"]>["login"]>>[0]
			): Promise<ApiKeyCredential> {
				if (process.env.PI_OFFLINE !== undefined) throw new Error("EAVS login metadata validation is disabled by PI_OFFLINE.");
				let onceOrigin: string | undefined;
				try {
					interaction.notify({
						type: "info",
						message:
							"Use an EAVS scoped virtual key, never an operator/master key. Pi stores this key unencrypted in auth.json. One EAVS connection is saved; signing in replaces it.",
					});
					const origin = serverAddress(
						(
							await interaction.prompt({
								type: "text",
								message: "EAVS server URL (HTTPS, or HTTP with an explicit exception)",
								signal: interaction.signal,
							})
						).trim()
					);
					interaction.signal.throwIfAborted();
					if (origin.startsWith("http:") && !policy.origins().includes(origin)) {
						const choice = await interaction.prompt({
							type: "select",
							message: `Allow unencrypted HTTP to ${origin}? Your scoped key and requests will use this connection. Only allow it on a trusted network.`,
							options: [
								{ id: "cancel", label: "Cancel" },
								{ id: "once", label: "Allow once (until reload/session shutdown)" },
								{ id: "save", label: "Save exact-origin exception" },
							],
							signal: interaction.signal,
						});
						interaction.signal.throwIfAborted();
						if (choice === "once") {
							policy.allowOnce(origin);
							onceOrigin = origin;
						} else if (choice === "save") policy.save(origin, interaction.signal);
						else throw unavailable();
					}
					serverOrigin(origin, httpOrigins(origin));
					const key = scopedKey(
						await interaction.prompt({ type: "secret", message: "EAVS scoped virtual key", signal: interaction.signal })
					);
					interaction.signal.throwIfAborted();
					interaction.notify({
						type: "progress",
						message: "Validating scoped inference catalog metadata only; no probe or inference.",
					});
					const projection = projectMetadata(origin, await fetchMetadata(origin, key, interaction.signal));
					interaction.signal.throwIfAborted();
					const credential: ApiKeyCredential = { type: "api_key", key, env: { EAVS_SERVER: origin } };
					const configured = connection(credential);
					if (!configured) throw unavailable();
					pending = { binding: configured.binding, projection };
					interaction.notify({
						type: "info",
						message: `Validated ${projection.models.length} chat models and ${projection.classifiers.length} classifiers; skipped ${projection.skipped} incomplete models. Prices are unverified estimates, not settlement; models labeled price unknown use zero local accounting placeholders, not verified free inference. Empty scope is valid. If Pi reports credential synchronization failure next, run /eavs-refresh for a safe diagnostic; local cache publication may have failed even though validation succeeded.`,
					});
					return credential;
				} catch (error) {
					if (onceOrigin) policy.revokeOnce(onceOrigin);
					throw error instanceof CatalogError ? error : unavailable();
				}
			},
			async check({ credential }: { credential?: ApiKeyCredential }) {
				const c = connection(credential);
				options.onAuthChange?.(!!c);
				return c ? { type: "api_key" as const, source: "EAVS scoped key" } : undefined;
			},
			async resolve({ credential }: { credential?: ApiKeyCredential }) {
				const c = connection(credential);
				options.onAuthChange?.(!!c);
				return c
					? {
							auth: { apiKey: c.key, headers: { Authorization: `Bearer ${c.key}` } },
							env: { EAVS_SERVER: c.origin },
							source: "EAVS scoped key",
						}
					: undefined;
			},
		},
	};

	// CreateProvider supplies native API dispatch without copying wire clients.
	const delegate = createProvider<NativeApi>({ id: "eavs", name: "EAVS", auth, models: [], api: apis });
	const guarded: Provider<NativeApi> = {
		...delegate,
		getModels: () => models,
		getAllModels: () => [...models, ...classifiers],
		filterModels: (list, credential) => (connection(credential)?.binding === binding ? list : []),
		filterAllModels: (list, credential) => (connection(credential)?.binding === binding ? list : []),
		async refreshModels(context) {
			const c = connection(context.credential);
			if (!c) {
				options.onAuthChange?.(false);
				await context.publish({
					persist: null,
					update: () => {
						models = [];
						classifiers = [];
						binding = undefined;
						pending = undefined;
					},
				});
				return;
			}
			try {
				let projection: Projection | undefined;
				if (pending?.binding === c.binding) projection = pending.projection;
				else if (context.allowNetwork && process.env.PI_OFFLINE === undefined)
					projection = projectMetadata(c.origin, await fetchMetadata(c.origin, c.key, context.signal));
				else if (binding === c.binding) return;
				const snapshot =
					projection?.models ??
					(context.stored?.etag === c.binding ? restoreCatalog(c.origin, context.stored.models, httpOrigins(c.origin)) : []);
				context.signal.throwIfAborted();
				await context.publish({
					persist: { models: snapshot, etag: c.binding },
					update: () => {
						models = snapshot;
						// Unlike the chat inventory, observed classifier IDs are
						// session-local metadata and never restored from disk.
						classifiers = projection?.classifiers ?? [];
						binding = c.binding;
						pending = undefined;
					},
				});
			} catch (error) {
				if (error instanceof CatalogError && error.kind === "transient" && binding === c.binding) {
					await context.publish({
						update: () => {
							classifiers = [];
						},
					});
					throw error;
				}
				// Fail closed on revocation or malformed metadata. A
				// cancelled generation cannot prune a newer publication (SDK guard).
				await context.publish({
					persist: null,
					update: () => {
						models = [];
						classifiers = [];
						binding = undefined;
						pending = undefined;
					},
				});
				throw error instanceof CatalogError ? error : unavailable();
			}
		},
		classify: classifierDispatch((id) => classifiers.find((entry) => entry.id === id), ownsKey, httpOrigins),
		stream(model, context, requestOptions) {
			return dispatch(
				model,
				(native, safeFetch, gatewayProvider, observe) =>
					delegate.stream(native, nativeContext(context, model.id, native), {
						...requestOptions,
						onProviderStreamEvent: async (data, actualModel) => {
							observe(data);
							await requestOptions?.onProviderStreamEvent?.(data, actualModel);
						},
						maxRetries: "eavsClientContract" in native ? 0 : requestOptions?.maxRetries,
						onPayload: async (payload, actualModel) => {
							const changed = await requestOptions?.onPayload?.(payload, actualModel);
							const final = changed === undefined ? payload : changed;
							return "eavsClientContract" in native ? adaptPayload(final) : final;
						},
						headers: gatewayHeaders(requestOptions, gatewayProvider),
						fetch: safeFetch,
					}),
				requestOptions?.apiKey
			);
		},
		streamSimple(model, context, requestOptions) {
			return dispatch(
				model,
				(native, safeFetch, gatewayProvider, observe) =>
					delegate.streamSimple(native, nativeContext(context, model.id, native), {
						...requestOptions,
						onProviderStreamEvent: async (data, actualModel) => {
							observe(data);
							await requestOptions?.onProviderStreamEvent?.(data, actualModel);
						},
						maxRetries: "eavsClientContract" in native ? 0 : requestOptions?.maxRetries,
						onPayload: async (payload, actualModel) => {
							const changed = await requestOptions?.onPayload?.(payload, actualModel);
							const final = changed === undefined ? payload : changed;
							return "eavsClientContract" in native ? adaptPayload(final) : final;
						},
						headers: gatewayHeaders(requestOptions, gatewayProvider),
						fetch: safeFetch,
					}),
				requestOptions?.apiKey
			);
		},
	};
	function dispatch(
		model: Model<NativeApi>,
		// The catalog path already pins the provider; X-Provider makes that pin
		// explicit so the gateway never falls back to model-name heuristics.
		run: (
			native: Model<NativeApi>,
			safeFetch: typeof fetch,
			gatewayProvider: string,
			observe: (data: unknown) => void
		) => ReturnType<Provider["streamSimple"]>,
		key?: string
	) {
		return lazyStream(model, async () => {
			const known = models.find((m) => m.id === model.id);
			if (!known || !key || model.baseUrl !== known.baseUrl || model.api !== known.api)
				throw new Error("EAVS model unavailable or route changed; refresh and select the model again.");
			const origin = new URL(known.baseUrl).origin;
			if (!ownsKey(origin, key)) throw new Error("EAVS connection changed; refresh or sign in again.");
			// Anthropic's installed SDK appends /v1/messages itself. Only this
			// validated catalog route loses its terminal /v1 at dispatch; never
			// normalize arbitrary caller URLs or change OpenAI API bases.
			const native = {
				...known,
				id: known.id.slice(known.id.indexOf("/") + 1),
				baseUrl: known.api === "anthropic-messages" ? known.baseUrl.slice(0, -3) : known.baseUrl,
			};
			let state: TransportState | undefined;
			const completion = new CompletionGuard(native.api === "openai-completions");
			const failure = () => describeFailure(state);
			let stream: ReturnType<Provider["streamSimple"]>;
			try {
				stream = run(
					native,
					secureFetch(
						origin,
						() => httpOrigins(origin),
						(next) => {
							state = next;
						}
					),
					known.id.slice(0, known.id.indexOf("/")),
					(data) => completion.observe(data)
				);
			} catch {
				throw new Error(failure());
			}
			return (async function* () {
				try {
					for await (const nativeEvent of stream) {
						const event = completion.finish(nativeEvent);
						if ("partial" in event) event.partial.model = model.id;
						if ("message" in event) event.message.model = model.id;
						if ("error" in event) {
							event.error.model = model.id;
							event.error.errorMessage = completion.errorMessage ?? failure();
						}
						yield event;
					}
				} catch {
					throw new Error(failure());
				}
			})();
		});
	}
	return guarded;
}
