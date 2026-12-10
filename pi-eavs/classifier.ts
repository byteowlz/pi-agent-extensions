import type { Provider } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { type EavsClassifier, unavailable } from "./catalog.js";
import { secureFetch } from "./transport.js";

export function classifierDispatch(
	find: (id: string) => EavsClassifier | undefined,
	ownsKey: (origin: string, key: string) => boolean,
	httpOrigins: (origin: string) => readonly string[]
): NonNullable<Provider["classify"]> {
	let systemOne: Provider | undefined;
	return async (model, context, requestOptions) => {
		const failure = (errorMessage: string) => ({
			api: model.api,
			provider: "eavs",
			model: model.id,
			answers: {},
			stopReason: requestOptions?.signal?.aborted ? ("aborted" as const) : ("error" as const),
			errorMessage,
			timestamp: Date.now(),
		});
		const known = find(model.id);
		const key = requestOptions?.apiKey;
		if (!known || !key || model.provider !== "eavs" || model.api !== known.api || model.baseUrl !== known.baseUrl)
			return failure("EAVS classifier unavailable or route changed; refresh and select the model again.");
		const origin = new URL(known.baseUrl).origin;
		const active = () => find(model.id) === known && ownsKey(origin, key);
		if (!active()) return failure("EAVS connection changed; refresh or sign in again.");

		// Call Pi's System One codec directly, not the built-in provider's auth
		// or model registry. The managed model is the only destination.
		systemOne ??= builtinProviders().find((provider) => provider.id === "typesafe");
		if (!systemOne?.classify) return failure("This Pi runtime does not include the System One classifier codec.");
		const slash = known.id.indexOf("/");
		const expectedUrl = `${known.baseUrl}/systemone`;
		let status: number | undefined;
		try {
			const send = secureFetch(
				origin,
				() => httpOrigins(origin),
				(state) => {
					if (state.stage === "sending" && !active()) throw unavailable();
					if (state.stage === "response") status = state.status;
				}
			);
			const result = await systemOne.classify({ ...known, id: known.id.slice(slash + 1) }, context, {
				apiKey: key,
				signal: requestOptions?.signal,
				timeoutMs: requestOptions?.timeoutMs,
				maxRetries: 0,
				fetch: (input, init) => {
					const request = new Request(input, init);
					if (request.url !== expectedUrl || request.method !== "POST" || !active()) throw unavailable();
					// Caller-supplied headers, transport and payload hooks cannot
					// replace the credential, deployment or path.
					request.headers.set("authorization", `Bearer ${key}`);
					request.headers.set("x-provider", known.id.slice(0, slash));
					return send(request);
				},
			});
			if (result.stopReason === "stop") return { ...result, model: known.id };
		} catch {
			return failure("EAVS classifier transport did not complete.");
		}
		// Report status only; never surface upstream error bodies or echoed inputs.
		return failure(
			status && status >= 400 ? `EAVS classifier returned HTTP ${status}.` : "EAVS classification did not complete."
		);
	};
}
